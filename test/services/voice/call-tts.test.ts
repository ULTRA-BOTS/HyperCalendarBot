import { describe, expect, mock, test } from 'bun:test';
import { type CallTtsEngines, createCallTts } from '../../../src/services/voice/call-tts.ts';
import { StressDictionary } from '../../../src/services/voice/stress-dictionary.ts';

function engines(overrides: Partial<CallTtsEngines> = {}) {
  const silero = mock(async (_text: string) => Buffer.from('silero'));
  const kokoro = mock(async (_text: string) => Buffer.from('kokoro'));
  const fallback = mock(async (_text: string, _lang: string) => Buffer.from('google'));
  const all: CallTtsEngines = {
    sileroTts: { synthesize: silero },
    kokoroTts: { synthesize: kokoro },
    stressDictionary: new StressDictionary({}),
    ...overrides,
  };
  return { all, silero, kokoro, fallback };
}

describe('createCallTts', () => {
  test('Russian goes to Silero, English to Kokoro, with newlines flattened', async () => {
    const { all, silero, kokoro, fallback } = engines();
    const tts = createCallTts(all);
    expect((await tts.synthesize('Привет\nмир', 'ru')).toString()).toBe('silero');
    expect(silero.mock.calls[0]?.[0]).not.toContain('\n');
    expect((await tts.synthesize('Hello\nworld', 'en')).toString()).toBe('kokoro');
    expect(kokoro.mock.calls[0]?.[0]).toBe('Hello world');
    expect(fallback).not.toHaveBeenCalled();
  });

  test('a failing preferred engine falls back to Google in the same language', async () => {
    const { all, fallback } = engines({
      kokoroTts: { synthesize: mock(async () => Promise.reject(new Error('down'))) },
    });
    expect((await createCallTts(all).synthesize('Hi', 'en')).toString()).toBe('google');
    expect(fallback.mock.calls[0]).toEqual(['Hi', 'en']);
  });

  test('Russian without the stress dictionary, or an unconfigured engine, uses Google', async () => {
    const { all, silero, fallback } = engines({ stressDictionary: undefined, kokoroTts: undefined });
    const tts = createCallTts(all);
    await tts.synthesize('Привет', 'ru');
    await tts.synthesize('Hi', 'en');
    expect(silero).not.toHaveBeenCalled();
    expect(fallback.mock.calls).toEqual([
      ['Привет', 'ru'],
      ['Hi', 'en'],
    ]);
  });
});
