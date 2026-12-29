import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { toCallLanguage, voiceLogger } from '../../../src/services/voice/types.ts';

describe('toCallLanguage', () => {
  const warn = spyOn(voiceLogger, 'warn');
  afterEach(() => warn.mockClear());

  test('keeps the supported call languages without a warning', () => {
    expect(toCallLanguage('en')).toBe('en');
    expect(toCallLanguage('ru')).toBe('ru');
    expect(warn).not.toHaveBeenCalled();
  });

  test('holds an unexpected code in Russian and warns about it', () => {
    expect(toCallLanguage('de')).toBe('ru');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toEqual({ language: 'de' });
  });
});
