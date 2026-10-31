// src/services/ai/ask-user-buttons.ts
// Callback data of ask_user buttons and the limits of the Telegram keyboard that carries them.
//
// Telegram rejects a button whose callback_data is over 64 UTF-8 bytes (BUTTON_DATA_INVALID) and
// Cyrillic costs two bytes a character, so an option over ~25 Russian characters cannot ride in
// its own callback data. Two forms therefore exist:
//   - `ai_btn:{text}` / `ai_btn:{userId}:{text}`: the answer is the payload. Kept whenever it fits,
//     so buttons already sitting in chats keep working.
//   - `ai_opt:{index}` / `ai_opt:{userId}:{index}`: the payload only makes the button unique. The
//     tap handler reads the answer from the label of the tapped button in the message's own inline
//     keyboard, so the AI gets the full option text however long it is and nothing is stored
//     server-side. A separate action name means an answer text can never be mistaken for an index
//     (the colon/numeric-prefix ambiguity documented at `parseAiBtnPayload`).

export const AI_BUTTON_ACTION = 'ai_btn';
export const AI_OPTION_ACTION = 'ai_opt';

const CALLBACK_DATA_MAX_BYTES = 64;

/**
 * Buttons per ask_user keyboard (docs/reference/telegram-limits.md: 100 buttons total). Telegram's own
 * docs name no size; third-party probes saw silent truncation only at ~300, so no option vanishes unseen.
 */
export const MAX_ASK_USER_OPTIONS = 100;

/**
 * Characters in one option. A button shows a few lines of label at most, so a longer option is not
 * readable as a button anyway; and the tap is acknowledged by editing "{question}\n\n✅ {answer}"
 * into the message, which Telegram refuses past 4096 characters. 200 leaves room for a question of
 * about 3800 characters, and even beyond that the answer alone (the fallback edit) always fits.
 */
export const MAX_ASK_USER_OPTION_CHARS = 200;

/** The reply_markup JSON cap recorded in docs/reference/telegram-limits.md. */
const MAX_KEYBOARD_JSON_BYTES = 10 * 1024;

/** Callback data for option `index`; the group form restricts the answer to `restrictedToUserId`. */
export function askUserCallbackData(index: number, option: string, restrictedToUserId?: number): string {
  const restriction = restrictedToUserId ? `${restrictedToUserId}:` : '';
  const direct = `${AI_BUTTON_ACTION}:${restriction}${option}`;
  if (Buffer.byteLength(direct, 'utf8') <= CALLBACK_DATA_MAX_BYTES) return direct;
  return `${AI_OPTION_ACTION}:${restriction}${index}`;
}

/** Parses an `ai_opt` payload: "{index}" (private) or "{userId}:{index}" (group). Undefined when malformed. */
export function parseAiOptionPayload(payload: string): { restrictedToUserId?: number } | undefined {
  const segments = payload.split(':');
  if (segments.length > 2 || !segments.every((segment) => /^\d+$/.test(segment))) return undefined;
  return segments.length === 2 ? { restrictedToUserId: Number(segments[0]) } : {};
}

/** The rows of an inline keyboard as Telegram returns them on the tapped message. */
export type InlineKeyboardRows = ReadonlyArray<ReadonlyArray<{ text: string; callback_data?: string }>>;

/**
 * What Telegram genuinely cannot carry, worded for the model so it can correct the call: an empty
 * question or option (a blank label removes its row), an option too long to read as a button or to be
 * acknowledged in the chat, more buttons than a keyboard holds, or labels whose keyboard JSON is over
 * the size cap. A label over 64 callback_data bytes is not a problem: it rides as an index.
 */
export function askUserInputProblem(
  question: string,
  options: readonly string[],
  restrictedToUserId?: number,
): string | undefined {
  if (question.trim() === '') return 'the question is empty';
  if (options.length > MAX_ASK_USER_OPTIONS) {
    return `${options.length} options do not fit on one Telegram keyboard (at most ${MAX_ASK_USER_OPTIONS}); offer fewer choices`;
  }
  const blank = options.findIndex((option) => option.trim() === '');
  if (blank !== -1) return `option ${blank + 1} is empty; every option needs visible button text`;
  const tooLong = options.findIndex((option) => option.length > MAX_ASK_USER_OPTION_CHARS);
  if (tooLong !== -1) {
    return `option ${tooLong + 1} is ${options[tooLong]?.length} characters long; a button label and its acknowledgement in the chat hold at most ${MAX_ASK_USER_OPTION_CHARS}; shorten it`;
  }
  const keyboard = options.map((option, index) => [
    { text: option, callback_data: askUserCallbackData(index, option, restrictedToUserId) },
  ]);
  const keyboardBytes = Buffer.byteLength(JSON.stringify({ inline_keyboard: keyboard }), 'utf8');
  if (keyboardBytes > MAX_KEYBOARD_JSON_BYTES) {
    return `the option labels add up to ${keyboardBytes} bytes of keyboard and Telegram carries at most ${MAX_KEYBOARD_JSON_BYTES}; shorten the options or offer fewer`;
  }
  return undefined;
}
