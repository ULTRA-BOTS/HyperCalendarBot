// ask_user answers of any length: the real sender builds the keyboard on a Telegram that refuses
// callback_data over 64 bytes, and the real tap handler turns each tap back into the exact option
// text. Incident 2026-10-31: "Создать у меня и пригласить Лену, Антона, Юлю" (45 characters, 87
// bytes with its prefix) made the whole question undeliverable (BUTTON_DATA_INVALID).

import { describe, expect, mock, test } from 'bun:test';
import { InlineKeyboardMarkup, type TelegramInlineKeyboardMarkup } from 'gramio';
import type { CallbackHandlerOpts } from '../../../src/bot/handlers/callback/types.ts';
import { t } from '../../../src/config/constants.ts';
import { cyrillicOption, fakeTelegram } from '../../helpers/ask-user-keyboard.ts';
import { makeCallbackHandler, makeCallbackTap } from '../../helpers/callback-handler.ts';

const ASKER = 2002;
const OTHER_MEMBER = 3001;
const GROUP_CHAT = -100200;
const QUESTION = 'Как поступить?';
const INCIDENT_OPTIONS = ['Создать у меня и пригласить Лену, Антона, Юлю', 'Оставить только у Лены', 'Отмена'];

type ButtonClick = NonNullable<CallbackHandlerOpts['onAiButtonClick']>;

interface TapSetting {
  by?: number;
  group?: boolean;
  /** The text of the tapped message as Telegram returns it; an answered question ends in "✅ answer". */
  text?: string;
  /** The inline keyboard the tapped message still carries; absent once it was answered or is too old to be readable. */
  keyboard?: TelegramInlineKeyboardMarkup;
}

function tap(data: string, { by = ASKER, group = false, text = QUESTION, keyboard }: TapSetting = {}) {
  const { ctx, answer, editText } = makeCallbackTap(data, { telegram_id: by, language: 'ru' });
  const chatId = group ? GROUP_CHAT : by;
  Object.assign(ctx, {
    chatId,
    from: { id: by },
    message: {
      id: 1,
      text,
      chat: { id: chatId, type: group ? 'supergroup' : 'private' },
      replyMarkup: keyboard && new InlineKeyboardMarkup(keyboard),
    },
  });
  return { ctx, answer, editText };
}

/** Asks `options` with the real sender and returns the keyboard the chat now shows. */
async function ask(options: string[], group: boolean): Promise<TelegramInlineKeyboardMarkup> {
  const { sender, sent } = fakeTelegram();
  await sender.sendButtons!(group ? GROUP_CHAT : ASKER, QUESTION, options, 'HTML', group ? ASKER : undefined);
  return sent[0]!;
}

function dataOfButton(keyboard: TelegramInlineKeyboardMarkup, index: number): string {
  return keyboard.inline_keyboard.flat()[index]!.callback_data!;
}

function setup() {
  const onAiButtonClick = mock<ButtonClick>(() => Promise.resolve());
  return { onAiButtonClick, handler: makeCallbackHandler({ onAiButtonClick }) };
}

describe('an ask_user option of any length reaches the AI unchanged', () => {
  for (const group of [false, true]) {
    for (const length of [20, 30, 60, 200]) {
      test(`${length} Cyrillic characters, ${group ? 'group' : 'private chat'}`, async () => {
        const option = cyrillicOption(length);
        const keyboard = await ask([option, 'Нет'], group);
        const { onAiButtonClick, handler } = setup();
        const { ctx, editText } = tap(dataOfButton(keyboard, 0), { group, keyboard });

        await handler(ctx);

        expect(onAiButtonClick).toHaveBeenCalledWith(ASKER, group ? GROUP_CHAT : ASKER, option);
        expect(editText).toHaveBeenCalledWith(`${QUESTION}\n\n✅ ${option}`, { entities: [] });
      });

      test(`${length} Cyrillic characters: the short option beside it still answers, ${group ? 'group' : 'private chat'}`, async () => {
        const keyboard = await ask([cyrillicOption(length), 'Нет'], group);
        const { onAiButtonClick, handler } = setup();
        const { ctx, editText } = tap(dataOfButton(keyboard, 1), { group, keyboard });

        await handler(ctx);

        expect(onAiButtonClick).toHaveBeenCalledWith(ASKER, group ? GROUP_CHAT : ASKER, 'Нет');
        expect(editText).toHaveBeenCalledWith(`${QUESTION}\n\n✅ Нет`, { entities: [] });
      });
    }
  }

  test.each(
    INCIDENT_OPTIONS.map((option, index) => [option, index] as const),
  )('incident question: "%s" is delivered and answered verbatim', async (option, index) => {
    const keyboard = await ask(INCIDENT_OPTIONS, false);
    const { onAiButtonClick, handler } = setup();
    const { ctx } = tap(dataOfButton(keyboard, index), { keyboard });

    await handler(ctx);

    expect(onAiButtonClick).toHaveBeenCalledWith(ASKER, ASKER, option);
  });

  test('an option that looks like an index payload is still just text', async () => {
    const keyboard = await ask(['ai_opt:1', '1001:Да'], true);
    const { onAiButtonClick, handler } = setup();

    await handler(tap(dataOfButton(keyboard, 0), { group: true, keyboard }).ctx);
    expect(onAiButtonClick).toHaveBeenLastCalledWith(ASKER, GROUP_CHAT, 'ai_opt:1');
    await handler(tap(dataOfButton(keyboard, 1), { group: true, keyboard }).ctx);
    expect(onAiButtonClick).toHaveBeenLastCalledWith(ASKER, GROUP_CHAT, '1001:Да');
  });
});

// Messages already in chats were sent with these exact payloads.
describe('ask_user buttons sent before the index form keep working', () => {
  test('private ai_btn payload', async () => {
    const { onAiButtonClick, handler } = setup();
    await handler(tap('ai_btn:Да').ctx);
    expect(onAiButtonClick).toHaveBeenCalledWith(ASKER, ASKER, 'Да');
  });

  test('group ai_btn payload, tapped by the asker', async () => {
    const { onAiButtonClick, handler } = setup();
    await handler(tap(`ai_btn:${ASKER}:19:00`, { group: true }).ctx);
    expect(onAiButtonClick).toHaveBeenCalledWith(ASKER, GROUP_CHAT, '19:00');
  });
});

describe('only the asking user may answer in a group', () => {
  test.each([
    ['a short option', 'Нет'],
    ['a long option', cyrillicOption(60)],
  ])('a tap by another member on %s is refused', async (_form, option) => {
    const keyboard = await ask([option, 'Нет'], true);
    const index = option === 'Нет' ? 1 : 0;
    const { onAiButtonClick, handler } = setup();
    const { ctx, answer, editText } = tap(dataOfButton(keyboard, index), { by: OTHER_MEMBER, group: true, keyboard });

    await handler(ctx);

    expect(answer).toHaveBeenCalledWith({ text: t('ru').callbackErrors.notYourQuestion, show_alert: false });
    expect(editText).not.toHaveBeenCalled();
    expect(onAiButtonClick).not.toHaveBeenCalled();
  });
});

describe('an index tap that cannot be read as an answer', () => {
  test('after the question was answered, a late tap is ignored quietly', async () => {
    const keyboard = await ask([cyrillicOption(60), 'Нет'], false);
    const { onAiButtonClick, handler } = setup();
    // Answering edits the message without its keyboard, so a client still showing the buttons taps a message with none.
    const { ctx, answer, editText } = tap(dataOfButton(keyboard, 0), { text: `${QUESTION}\n\n✅ Нет` });

    await handler(ctx);

    expect(answer).toHaveBeenCalledWith();
    expect(editText).not.toHaveBeenCalled();
    expect(onAiButtonClick).not.toHaveBeenCalled();
  });

  test('on a message whose keyboard is no longer readable, the user is told and the AI is not run', async () => {
    const keyboard = await ask([cyrillicOption(60), 'Нет'], false);
    const { onAiButtonClick, handler } = setup();
    const { ctx, answer, editText } = tap(dataOfButton(keyboard, 0));

    await handler(ctx);

    expect(answer).toHaveBeenCalledWith({ text: t('ru').callbackErrors.unavailable, show_alert: true });
    expect(editText).not.toHaveBeenCalled();
    expect(onAiButtonClick).not.toHaveBeenCalled();
  });

  test.each([
    'ai_opt:abc',
    'ai_opt:1:2:3',
    'ai_opt:',
  ])('malformed data %p is acknowledged and ignored', async (data) => {
    const { onAiButtonClick, handler } = setup();
    const { ctx, answer } = tap(data);

    await handler(ctx);

    expect(answer).toHaveBeenCalledWith();
    expect(onAiButtonClick).not.toHaveBeenCalled();
  });
});
