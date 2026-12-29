// src/services/voice/call-tts.ts
import type { KokoroTtsService } from './kokoro-tts-service.ts';
import type { SileroTtsService } from './silero-tts-service.ts';
import type { StressDictionary } from './stress-dictionary.ts';
import { markStress, numbersToWords } from './stress-marker.ts';
import type { TtsService } from './tts-service.ts';
import { voiceLogger } from './types.ts';

/** The speech engines a call can use; only the Google fallback is always present. */
export interface CallTtsEngines {
  sileroTts?: Pick<SileroTtsService, 'synthesize'>;
  kokoroTts?: Pick<KokoroTtsService, 'synthesize'>;
  stressDictionary?: StressDictionary;
  fallbackTts: Pick<TtsService, 'synthesize'>;
}

export interface CallTts {
  synthesize(text: string, lang: string): Promise<Buffer>;
}

/**
 * Language-aware call speech: Silero for Russian (needs the stress dictionary), Kokoro for English,
 * the Google fallback for anything else or when the preferred engine fails.
 */
export function createCallTts(engines: CallTtsEngines): CallTts {
  const { sileroTts, kokoroTts, stressDictionary, fallbackTts } = engines;
  return {
    synthesize: async (text, lang) => {
      const clean = text.replace(/\n/g, ' ');
      if (lang === 'ru' && sileroTts && stressDictionary) {
        try {
          voiceLogger.info({ engine: 'silero', lang }, 'Voice call TTS');
          return await sileroTts.synthesize(markStress(numbersToWords(clean), stressDictionary));
        } catch (err) {
          voiceLogger.warn({ err }, 'Silero TTS failed, falling back to Google');
        }
      } else if (lang === 'en' && kokoroTts) {
        try {
          voiceLogger.info({ engine: 'kokoro', lang }, 'Voice call TTS');
          return await kokoroTts.synthesize(clean);
        } catch (err) {
          voiceLogger.warn({ err }, 'Kokoro TTS failed, falling back to Google');
        }
      } else {
        voiceLogger.info({ engine: 'google', lang }, 'Voice call TTS');
      }
      return fallbackTts.synthesize(clean, lang);
    },
  };
}
