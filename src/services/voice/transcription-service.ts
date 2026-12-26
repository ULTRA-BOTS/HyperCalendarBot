// src/services/voice/transcription-service.ts
// Speech-to-text of voice messages: Groq Whisper, then Hugging Face Whisper when Groq fails.
import {
  createTranscriber,
  groqWhisper,
  huggingFaceWhisper,
  type SpeechProvider,
  type Transcriber,
} from 'telegram-bot-kit/voice';
import { voiceLogger } from './types';

export class TranscriptionService {
  private transcriber: Transcriber;

  constructor(groqApiKey: string, hfToken?: string) {
    const providers: SpeechProvider[] = [groqWhisper({ apiKey: groqApiKey })];
    if (hfToken) providers.push(huggingFaceWhisper({ token: hfToken }));
    this.transcriber = createTranscriber({
      providers,
      onProviderError: ({ provider, error, willRetry }) =>
        voiceLogger.warn({ err: error, provider, willRetry }, 'Speech-to-text attempt failed'),
    });
  }

  /** The spoken text; empty when the recording holds no speech. */
  async transcribe(audioBuffer: Buffer, mimeType = 'audio/ogg'): Promise<string> {
    const startMs = Date.now();
    const { text, provider } = await this.transcriber.transcribe({ data: audioBuffer, mimeType });
    voiceLogger.info({ elapsed: Date.now() - startMs, textLen: text.length, provider }, 'Voice transcribed');
    return text;
  }
}
