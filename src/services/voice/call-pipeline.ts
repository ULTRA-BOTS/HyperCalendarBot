// src/services/voice/call-pipeline.ts
import type { DatabaseService } from '../../database/index.ts';
import { createCallQueue, createCallWorker, type CallRequest } from '../../worker/call-queue.ts';
import { CalendarBotAgent } from '../ai/agent.ts';
import type { AgentConfig } from '../ai/types.ts';
import { ConversationLogger } from '../conversation-logger.ts';
import { EventService } from '../event/event-service.ts';
import { HolidayService } from '../holiday/holiday-service.ts';
import { ReminderMaterializer } from '../notification/materializer.ts';
import { CallManager } from './call-manager.ts';
import { CallSession, createCallAgent } from './call-session.ts';
import { CallSessionManager } from './call-session-manager.ts';
import { type CallTtsEngines, createCallTts } from './call-tts.ts';
import { FluxStreamingSTT } from './flux-streaming-stt.ts';
import { NovaStreamingSTT } from './nova-streaming-stt.ts';
import { ThinkingPhrasePlayer } from './thinking-phrase-player.ts';
import { TtsTranslationService } from './tts-translation.ts';
import { voiceLogger } from './types.ts';
import { createVoiceSender, type VoiceBotApi } from './voice-sender.ts';

export interface VoiceCallPipelineDeps {
  redisUrl: string;
  deepgramApiKey: string;
  /** The Python bridge that rings the user and streams the call audio (service-tier.ts). */
  bridgeScript: string;
  db: DatabaseService;
  /** The bot API; index.ts patches it once the bot exists, so it is only called after startup. */
  bot: VoiceBotApi;
  agentConfig: AgentConfig;
  tts: CallTtsEngines;
  onWorkerFailed: (job: { id?: string } | undefined, err: Error) => void;
}

export interface VoiceCallPipeline {
  callQueue: { enqueue(data: CallRequest): Promise<void> };
  /** The live-call agent, drained on shutdown like the chat agent. */
  voiceAgent: { drain(settleMs: number): Promise<void> };
  close(): Promise<void>;
}

/**
 * Wires outbound voice calls: the BullMQ call queue and worker, the CallManager that rings through the
 * Python bridge, and the live CallSession (Deepgram STT, the calendar agent, language-aware TTS).
 */
export function createVoiceCallPipeline(deps: VoiceCallPipelineDeps): VoiceCallPipeline {
  const { db, bot } = deps;
  if (!deps.deepgramApiKey) voiceLogger.warn('DEEPGRAM_API_KEY is not set — STT will not work');

  const voiceSender = createVoiceSender(bot);
  const voiceAgent = new CalendarBotAgent(deps.agentConfig, voiceSender);
  const callAgent = createCallAgent(voiceAgent, {
    sender: voiceSender,
    eventService: new EventService({
      eventRepo: db.events,
      materializer: new ReminderMaterializer(db.eventReminders, db.notificationPreferences),
    }),
    chatHistory: db.chatHistory,
    conversationLogger: new ConversationLogger(db.chatHistory),
    userRepo: db.users,
    eventReminderRepo: db.eventReminders,
    holidayService: new HolidayService(db.holidays),
  });
  const tts = createCallTts(deps.tts);

  const callSessionManager = new CallSessionManager({
    createSession: (sessionId, userId, language, ws, openerText) =>
      CallSession.create({
        sessionId,
        userId,
        language,
        ws,
        createNovaStt: () => new NovaStreamingSTT(deps.deepgramApiKey),
        createFluxStt: () => new FluxStreamingSTT(deps.deepgramApiKey),
        createThinkingPlayer: () => new ThinkingPhrasePlayer(language),
        agent: callAgent,
        tts,
        openerText,
      }),
  });
  callSessionManager.startServer();

  const translation = new TtsTranslationService();
  const callManager = new CallManager({
    callLogRepo: db.callLog,
    translateText: (text, lang) => translation.translate(text, lang),
    pyBridgePath: deps.bridgeScript,
    registerSession: (sessionId, userId, language, openerText) =>
      callSessionManager.registerSession(sessionId, userId, language, openerText),
    unregisterSession: (sessionId) => callSessionManager.unregisterSession(sessionId),
    notifyUser: (userId, msg) => {
      bot
        .sendMessage(userId, msg)
        .catch((err) => voiceLogger.error({ err, userId }, 'Failed to send call failure notification'));
    },
  });

  const callQueue = createCallQueue({ url: deps.redisUrl }, db.callLog);
  const worker = createCallWorker({ url: deps.redisUrl }, callManager);
  worker.on('failed', deps.onWorkerFailed);

  return {
    callQueue,
    voiceAgent,
    close: async () => {
      await worker.close();
      await callQueue.queue.close();
    },
  };
}
