import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, type Mock, mock, setSystemTime, test } from 'bun:test';
import { Scene } from '@gramio/scenes';
import type { InlineKeyboard, TelegramInlineKeyboardMarkup } from 'gramio';
import { createCallbackHandler } from '../../../src/bot/handlers/callback.handler.ts';
import type { BotCallbackContext } from '../../../src/bot/types.ts';
import { migrations } from '../../../src/database/migrations.ts';
import { ChatHistoryRepository } from '../../../src/database/repositories/chat-history.repository.ts';
import { EventRepository } from '../../../src/database/repositories/event.repository.ts';
import { EventReminderRepository } from '../../../src/database/repositories/event-reminder.repository.ts';
import { HolidayRepository } from '../../../src/database/repositories/holiday.repository.ts';
import { NotificationPreferencesRepository } from '../../../src/database/repositories/notification-preferences.repository.ts';
import { ParticipantRepository } from '../../../src/database/repositories/participant.repository.ts';
import { UserRepository } from '../../../src/database/repositories/user.repository.ts';
import { runMigrations } from '../../../src/database/schema.ts';
import type { User } from '../../../src/database/types.ts';
import { _resetToolThrottleForTest, executeTool } from '../../../src/services/ai/tool-executor.ts';
import type { AgentContext } from '../../../src/services/ai/types.ts';
import { ConversationLogger } from '../../../src/services/conversation-logger.ts';
import { EventService } from '../../../src/services/event/event-service.ts';
import { HolidayService } from '../../../src/services/holiday/holiday-service.ts';
import { NotificationPreferencesService } from '../../../src/services/notification/preferences.ts';
import { createVoiceSender } from '../../../src/services/voice/voice-sender.ts';
import type { ImageRenderJob } from '../../../src/worker/image-render.queue.ts';
import { makeImageDelivery } from '../../fixtures/image-delivery.ts';
import { png } from '../../fixtures/png.ts';

// Replay of 2026-09-27 (synthetic ids): on Sunday night the user asked to cancel "all English on
// Tuesday". The model listed two PAST Tuesdays and the two lessons of the coming Tuesday, printed
// UTC clock times as local, and after the tap deleted all four.
const NOW = new Date('2026-09-27T21:12:13Z');
const ACTOR = 7001;
const OTHER_MEMBER = 7002;
const GROUP_CHAT = -100500;

interface Sent {
  chatId: number;
  text: string;
  buttons: { label: string; data: string }[];
}

/** The callback fields the delete-confirmation route reads from a button tap. */
interface Tap {
  data: string;
  chatId: number;
  dbUser: User;
  from: { id: number };
  answer: Mock<() => Promise<void>>;
  editText: Mock<(text: string, opts?: { [key: string]: unknown }) => Promise<void>>;
  message: { id: number; text: string; entities: []; chat: { id: number; type: 'private' } };
}

function keyboardButtons(keyboard: InlineKeyboard): { label: string; data: string }[] {
  return keyboard
    .toJSON()
    .inline_keyboard.flat()
    .map((button) => ({ label: button.text, data: 'callback_data' in button ? String(button.callback_data) : '' }));
}

describe('bot-rendered delete confirmation', () => {
  let db: Database;
  let user: User;
  let eventService: EventService;
  let sent: Sent[];
  let continuations: { text: string; chatId: number }[];
  let ids: { sep1: number; sep8: number; lessonWithAlex: number; lesson: number };
  let onContinuation: ((ctx: AgentContext) => Promise<void>) | undefined;

  function context(overrides: Partial<AgentContext> = {}): AgentContext {
    return {
      user,
      chatId: ACTOR,
      messageText: '',
      isGroup: false,
      eventService,
      participantRepo: new ParticipantRepository(db),
      holidayService: new HolidayService(new HolidayRepository(db)),
      chatHistory: new ChatHistoryRepository(db),
      userRepo: new UserRepository(db),
      eventReminderRepo: new EventReminderRepository(db),
      conversationLogger: new ConversationLogger(new ChatHistoryRepository(db)),
      sender: {
        sendMessage: async () => ({ message_id: 1 }),
        editMessageText: async () => {},
        sendMessageWithKeyboard: async (chatId: number, text: string, keyboard: InlineKeyboard) => {
          sent.push({ chatId, text, buttons: keyboardButtons(keyboard) });
          return { message_id: 50 };
        },
      },
      ...overrides,
    };
  }

  // A tap carries only the fields the delete-confirmation route reads, so the one cast to the full
  // callback context lives here instead of at every call site.
  function callbackHandler(): (press: Tap) => Promise<void> {
    const handler = createCallbackHandler(
      eventService,
      new Scene('unused'),
      new HolidayService(new HolidayRepository(db)),
      new NotificationPreferencesService(new NotificationPreferencesRepository(db)),
      {
        agentContinuation: {
          agent: {
            run: async (ctx: AgentContext) => {
              continuations.push({ text: ctx.messageText, chatId: ctx.chatId });
              await onContinuation?.(ctx);
              return { responseText: '', toolCalls: [], toolResults: [] };
            },
          },
          buildContext: (u, chatId, messageText, groupInfo) =>
            context({
              user: u,
              chatId,
              messageText,
              isGroup: groupInfo?.isGroup ?? false,
              groupChatId: groupInfo?.groupChatId,
            }),
        },
      },
    );
    return async (press) => {
      await handler(press as unknown as BotCallbackContext);
    };
  }

  function tap(data: string, message: Sent, clickerId = ACTOR): Tap {
    return {
      data,
      chatId: message.chatId,
      dbUser: clickerId === ACTOR ? user : { ...user, telegram_id: clickerId },
      from: { id: clickerId },
      answer: mock(() => Promise.resolve()),
      editText: mock((_text: string, _opts?: { [key: string]: unknown }) => Promise.resolve()),
      message: { id: 50, text: message.text, entities: [], chat: { id: message.chatId, type: 'private' } },
    };
  }

  function alive(eventId: number): boolean {
    return eventService.getEvent(eventId, ACTOR) !== null;
  }

  beforeEach(() => {
    setSystemTime(NOW);
    _resetToolThrottleForTest();
    db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    runMigrations(db, migrations);
    const users = new UserRepository(db);
    user = users.create({ telegram_id: ACTOR, timezone: 'Europe/Belgrade', language: 'ru' });
    users.create({ telegram_id: OTHER_MEMBER, timezone: 'Europe/Belgrade', language: 'ru' });
    eventService = new EventService({ eventRepo: new EventRepository(db) });
    const lesson = (title: string, start: string, end: string) =>
      eventService.createEvent({ user_id: ACTOR, title, start_at: start, end_at: end, timezone: 'Europe/Belgrade' }).id;
    ids = {
      sep1: lesson('Английский', '2026-09-01T11:30:00.000Z', '2026-09-01T12:30:00.000Z'),
      sep8: lesson('Английский', '2026-09-08T11:30:00.000Z', '2026-09-08T12:30:00.000Z'),
      lessonWithAlex: lesson('Английский с Алексом', '2026-09-29T10:30:00.000Z', '2026-09-29T11:30:00.000Z'),
      lesson: lesson('Английский', '2026-09-29T11:30:00.000Z', '2026-09-29T12:30:00.000Z'),
    };
    sent = [];
    continuations = [];
    onContinuation = undefined;
  });

  afterEach(() => {
    setSystemTime();
  });

  async function askAll(ctx = context()): Promise<Sent> {
    const result = await executeTool(ctx, 'ask_user', {
      question: 'Удалить все занятия «Английский», запланированные во вторник?',
      options: ['Да', 'Нет'],
      event_ids: [ids.sep1, ids.sep8, ids.lessonWithAlex, ids.lesson],
    });
    expect(result.success).toBe(true);
    expect(result.stopLoop).toBe(true);
    expect(sent).toHaveLength(1);
    return sent[0]!;
  }

  test('the list shows local times, marks the past Tuesdays and offers upcoming-only separately', async () => {
    const message = await askAll();

    expect(message.text).toContain('«Английский» — вт, 1 сентября, 13:30–14:30 · уже прошло');
    expect(message.text).toContain('«Английский» — вт, 8 сентября, 13:30–14:30 · уже прошло');
    expect(message.text).toContain('«Английский с Алексом» — вт, 29 сентября, 12:30–13:30');
    expect(message.text).toContain('«Английский» — вт, 29 сентября, 13:30–14:30');
    expect(message.text).not.toContain('10:30');
    expect(message.text).not.toMatch(/\bid\b|#\d/);
    expect(message.buttons.map((button) => button.label)).toEqual([
      '🗑 Только предстоящие (2)',
      'Вкл. прошедшие (4)',
      'Отмена',
    ]);
  });

  test('tapping upcoming-only deletes the coming Tuesday and keeps the past ones', async () => {
    const message = await askAll();
    const upcomingOnly = message.buttons[0]!.data;
    const ctx = tap(upcomingOnly, message);
    await callbackHandler()(ctx);

    expect(alive(ids.lessonWithAlex)).toBe(false);
    expect(alive(ids.lesson)).toBe(false);
    expect(alive(ids.sep1)).toBe(true);
    expect(alive(ids.sep8)).toBe(true);
    const [edited] = ctx.editText.mock.calls[0]!;
    expect(edited).toStartWith(message.text);
    expect(edited).toContain('✅ Удалено: 2');
    expect(edited).toContain('Прошедшие не тронуты: 2');
    expect(continuations).toHaveLength(1);
    expect(continuations[0]!.text).toContain('If you show a picture, show 2026-09-29.');

    // The model then tries the past ones anyway: refused, rows stay.
    const again = await executeTool(context({ messageText: 'Да' }), 'delete_event', { event_id: ids.sep1 });
    expect(again.success).toBe(false);
    expect(again.mutationState).toBe('not_applied');
    expect(alive(ids.sep1)).toBe(true);
  });

  test('past events are deleted only with the explicit including-past button', async () => {
    const message = await askAll();
    await callbackHandler()(tap(message.buttons[1]!.data, message));
    expect(Object.values(ids).map(alive)).toEqual([false, false, false, false]);
  });

  // #506: the tap deletes in its own context, so the run that follows must still know the changed
  // days; otherwise a picture of the past 2026-09-01 hides the deleted coming Tuesday.
  test('a past-day picture in the run after the tap shows the coming Tuesday', async () => {
    const rendered: string[] = [];
    let output = '';
    onContinuation = async (ctx) => {
      const imageDelivery = makeImageDelivery(async (job: ImageRenderJob) => {
        if (job.type === 'daily-agenda') rendered.push(job.data.date);
        return png();
      }).delivery;
      const result = await executeTool(
        { ...ctx, sender: { ...ctx.sender!, sendPhoto: async () => ({ message_id: 3 }) }, imageDelivery },
        'render_day_image',
        { date: '2026-09-01' },
      );
      await imageDelivery.whenIdle();
      output = String(result.output);
    };
    const message = await askAll();
    await callbackHandler()(tap(message.buttons[1]!.data, message));

    expect(rendered).toEqual(['2026-09-29']);
    expect(output).toContain('2026-09-29');
  });

  test('a delete without a tap on the bot list is refused, also after a typed "Да"', async () => {
    const skipped = await executeTool(context({ messageText: '24 сентября удали урок' }), 'delete_event', {
      event_id: ids.lesson,
    });
    expect(skipped.success).toBe(false);
    expect(skipped.mutationState).toBe('not_applied');

    await askAll();
    const typed = await executeTool(context({ messageText: 'Да' }), 'delete_event', { event_id: ids.lesson });
    expect(typed.success).toBe(false);
    expect(alive(ids.lesson)).toBe(true);
  });

  test('cancel deletes nothing and keeps the list', async () => {
    const message = await askAll();
    const ctx = tap(message.buttons[2]!.data, message);
    await callbackHandler()(ctx);
    expect(Object.values(ids).map(alive)).toEqual([true, true, true, true]);
    expect(ctx.editText.mock.calls[0]![0]).toStartWith(message.text);
    expect(continuations).toHaveLength(0);
  });

  test("another group member's tap or an expired list deletes nothing", async () => {
    const groupCtx = context({ chatId: GROUP_CHAT, isGroup: true, groupChatId: GROUP_CHAT });
    const message = await askAll(groupCtx);
    const foreign = tap(message.buttons[1]!.data, message, OTHER_MEMBER);
    await callbackHandler()(foreign);
    expect(foreign.answer).toHaveBeenCalledWith(expect.objectContaining({ show_alert: true }));
    expect(Object.values(ids).map(alive)).toEqual([true, true, true, true]);

    setSystemTime(new Date(NOW.getTime() + 31 * 60_000));
    await callbackHandler()(tap(message.buttons[1]!.data, message));
    expect(Object.values(ids).map(alive)).toEqual([true, true, true, true]);
  });

  // Replay of 2026-09-23: six events confirmed, the model deleted five and replied "all deleted".
  // Now the tap deletes every confirmed event, and one that cannot be deleted is named everywhere.
  test('every confirmed event is deleted by the tap, and a failed one is reported, not hidden', async () => {
    const message = await askAll();
    eventService.deleteEvent(ids.lesson, ACTOR); // gone before the tap, e.g. from another device
    const ctx = tap(message.buttons[1]!.data, message);
    await callbackHandler()(ctx);

    expect([ids.sep1, ids.sep8, ids.lessonWithAlex].map(alive)).toEqual([false, false, false]);
    const [edited] = ctx.editText.mock.calls[0]!;
    expect(edited).toContain('✅ Удалено: 3');
    expect(edited).toContain('⚠️ Не удалось удалить: «Английский»');
    const report = continuations[0]!.text;
    expect(report).toContain(`Failed: #${ids.lesson} «Английский»`);
    expect(report).toContain(`#${ids.lessonWithAlex} «Английский с Алексом»`);
  });

  test('a tap can be used once', async () => {
    const message = await askAll();
    await callbackHandler()(tap(message.buttons[0]!.data, message));
    const second = tap(message.buttons[1]!.data, message);
    await callbackHandler()(second);
    expect(alive(ids.sep1)).toBe(true);
    expect(second.answer).toHaveBeenCalledWith(expect.objectContaining({ show_alert: true }));
  });

  test('an unknown id sends nothing and names the id', async () => {
    const result = await executeTool(context(), 'ask_user', {
      question: 'Удалить?',
      options: ['Да'],
      event_ids: [999_999],
    });
    expect(result.success).toBe(false);
    expect(result.error).toContain('999999');
    expect(sent).toHaveLength(0);
  });

  test('an event created earlier in the same run can be undone without a confirmation', async () => {
    const ctx = context();
    const created = await executeTool(ctx, 'create_event', {
      title: 'Дубль',
      start_at: '2026-09-30T10:00:00.000Z',
      end_at: '2026-09-30T11:00:00.000Z',
    });
    expect(created.success).toBe(true);
    const createdId = [...(ctx.createdEventIds ?? [])][0]!;
    const undone = await executeTool(ctx, 'delete_event', { event_id: createdId });
    expect(undone.success).toBe(true);
    expect(alive(createdId)).toBe(false);
  });

  test('a code-defined intent workflow deletes after its own confirmation', async () => {
    const result = await executeTool(context({ toolOrigin: 'intent_workflow' }), 'delete_event', {
      event_id: ids.lesson,
    });
    expect(result.success).toBe(true);
    expect(alive(ids.lesson)).toBe(false);
  });

  // Ticket 608: speaking the list used to approve its upcoming events at once, so a caller who
  // said no could still lose them. A call now gets the same bot list in the chat, and only a tap
  // there deletes.
  test('on a call the list goes to the chat, and a delete after the caller says no is refused', async () => {
    const spoken = await executeTool(
      context({ inputMode: 'live_call', messageText: 'удали урок во вторник' }),
      'ask_user',
      {
        question: 'Удалить?',
        options: ['Да', 'Нет'],
        event_ids: [ids.sep1, ids.lesson],
      },
    );
    expect(spoken.success).toBe(true);
    expect(spoken.awaitingInput).toEqual(expect.objectContaining({ kind: 'speech' }));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.chatId).toBe(ACTOR);
    expect(sent[0]!.text).toContain('вт, 29 сентября, 13:30–14:30');

    for (const answer of ['нет', 'да']) {
      const later = await executeTool(context({ inputMode: 'live_call', messageText: answer }), 'delete_event', {
        event_id: ids.lesson,
      });
      expect(later.success).toBe(false);
      expect(later.mutationState).toBe('not_applied');
    }
    expect(alive(ids.lesson)).toBe(true);

    await callbackHandler()(tap(sent[0]!.buttons[0]!.data, sent[0]!));
    expect(alive(ids.lesson)).toBe(false);
    expect(alive(ids.sep1)).toBe(true);
  });

  test("the call's own sender delivers the list with its buttons to the caller's chat", async () => {
    // The production live-call sender (index.ts) — not a test double with every capability.
    const markups: { chatId: number; text: string; markup?: TelegramInlineKeyboardMarkup }[] = [];
    const sender = createVoiceSender({
      sendMessage: async (chatId, text, _parseMode, markup) => {
        markups.push({ chatId, text, markup });
        return { message_id: 60 };
      },
      editMessage: async () => {},
    });
    const spoken = await executeTool(
      context({ inputMode: 'live_call', messageText: 'удали урок во вторник', sender }),
      'ask_user',
      { question: 'Удалить?', options: ['Да', 'Нет'], event_ids: [ids.lesson] },
    );

    expect(spoken.success).toBe(true);
    expect(markups).toHaveLength(1);
    expect(markups[0]!.chatId).toBe(ACTOR);
    expect(markups[0]!.markup?.inline_keyboard.flat().length).toBeGreaterThan(0);
  });

  // 2026-12-28: a class every second day since 5 December was listed by that first date, the tap
  // meant for tomorrow removed every date, and the report to the model named 5 December.
  describe('a recurring series on the list', () => {
    const WHOLE = 'вся серия, все даты';
    const EVERY_SECOND_DAY = 'FREQ=DAILY;INTERVAL=2;UNTIL=20261231T225959Z';

    beforeEach(() => {
      setSystemTime(new Date('2026-12-28T21:33:00Z'));
    });

    const classes = (userId = ACTOR, rule = EVERY_SECOND_DAY) =>
      eventService.createEvent({
        user_id: userId,
        title: 'Занятие',
        start_at: '2026-12-05T11:30:00.000Z',
        end_at: '2026-12-05T14:30:00.000Z',
        timezone: 'Europe/Belgrade',
        recurrence_rule: rule,
      }).id;

    async function listOf(eventId: number): Promise<Sent> {
      const result = await executeTool(context(), 'ask_user', {
        question: 'Удалить?',
        options: ['Да', 'Нет'],
        event_ids: [eventId],
      });
      expect(result.success).toBe(true);
      return sent.at(-1)!;
    }

    async function tapFirst(message: Sent): Promise<string> {
      await callbackHandler()(tap(message.buttons[0]!.data, message));
      return continuations.at(-1)!.text;
    }

    test('the list and the report give the next date and say every date goes', async () => {
      const id = classes();
      const message = await listOf(id);
      expect(message.text).toContain(`«Занятие» — вт, 29 декабря, 12:30–15:30 · ${WHOLE}`);
      expect(message.text).not.toContain('5 декабря');
      expect(message.buttons[0]!.label).toBe('🗑 Удалить всю серию');

      const report = await tapFirst(message);
      expect(report).toContain(`#${id} «Занятие» (2026-12-29 12:30 local; recurring series, every date of it)`);
      expect(report).toContain('If you show a picture, show 2026-12-29.');
      expect(alive(id)).toBe(false);
    });

    test('an accepted invitation series is listed and reported the same way, and declined', async () => {
      const id = classes(OTHER_MEMBER);
      const participants = new ParticipantRepository(db);
      participants.add(id, ACTOR, 'accepted');
      const message = await listOf(id);
      expect(message.text).toContain(`«Занятие» — вт, 29 декабря, 12:30–15:30 · ${WHOLE}`);
      expect(message.buttons[0]!.label).toBe('🗑 Убрать всю серию у себя');

      const report = await tapFirst(message);
      expect(report).toContain(
        '(2026-12-29 12:30 local; recurring series, every date of it; an invitation, declined for the user, the organizer keeps it)',
      );
      expect(report).toContain('If you show a picture, show 2026-12-29.');
      expect(participants.findByEventAndUser(id, ACTOR)?.status).toBe('declined');
      expect(eventService.getEvent(id, OTHER_MEMBER)).not.toBeNull();
    });

    test('a cancelled date is skipped', async () => {
      const id = classes();
      eventService.cancelOccurrence(id, ACTOR, '2026-12-29T11:30:00.000Z');
      expect((await listOf(id)).text).toContain('«Занятие» — чт, 31 декабря, 12:30–15:30');
    });

    test('a moved date is shown where it moved to', async () => {
      const id = classes();
      new EventRepository(db).createException(id, {
        user_id: ACTOR,
        title: 'Занятие',
        start_at: '2026-12-30T10:00:00.000Z',
        end_at: '2026-12-30T13:00:00.000Z',
        timezone: 'Europe/Belgrade',
        original_start_at: '2026-12-29T11:30:00.000Z',
      });
      expect((await listOf(id)).text).toContain('«Занятие» — ср, 30 декабря, 11:00–14:00');
    });

    test('an all-day series falling today shows today, not the next year', async () => {
      const id = eventService.createEvent({
        user_id: ACTOR,
        title: 'Годовщина',
        start_at: '2000-12-27T23:00:00.000Z',
        all_day: true,
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=YEARLY',
      }).id;
      expect((await listOf(id)).text).toContain(`«Годовщина» — пн, 28 декабря · ${WHOLE}`);
    });

    test('a date moved months ahead does not hide a nearer one', async () => {
      const id = classes(ACTOR, 'FREQ=WEEKLY');
      new EventRepository(db).createException(id, {
        user_id: ACTOR,
        title: 'Занятие',
        start_at: '2027-04-01T10:00:00.000Z',
        end_at: '2027-04-01T13:00:00.000Z',
        timezone: 'Europe/Belgrade',
        original_start_at: '2027-01-09T11:30:00.000Z',
      });
      expect((await listOf(id)).text).toContain('«Занятие» — сб, 2 января 2027, 12:30–15:30');
    });

    test('a date years ahead is still found, so the series is not taken for a finished one', async () => {
      const id = classes(ACTOR, 'FREQ=YEARLY;INTERVAL=6;COUNT=2');
      expect((await listOf(id)).text).toContain(`«Занятие» — вс, 5 декабря 2032, 12:30–15:30 · ${WHOLE}`);
    });

    test('a rule repeating more than daily is listed by its first date without being expanded', async () => {
      for (const rule of [
        'FREQ=SECONDLY',
        'FREQ=HOURLY;COUNT=999',
        'FREQ=DAILY;BYHOUR=+1,2',
        'FREQ=MONTHLY;INTERVAL=-1',
        'FREQ=DAILY;INTERVAL=',
        'FREQ=DAILY;INTERVAL=1,2',
        'FREQ=DAILY;FREQ=SECONDLY',
      ]) {
        const id = classes(ACTOR, rule);
        const message = await listOf(id);
        // Not searched is not the same as over: no "already ended" mark.
        expect(message.text).toContain(`«Занятие» — сб, 5 декабря, 12:30–15:30 · ${WHOLE}`);
      }
    });

    test('a date still running since yesterday asks for the picture of today', async () => {
      // 00:30 on 30 December in Belgrade, inside the 23:00–01:00 date of the 29th.
      setSystemTime(new Date('2026-12-29T23:30:00Z'));
      const id = eventService.createEvent({
        user_id: ACTOR,
        title: 'Дежурство',
        start_at: '2026-12-22T22:00:00.000Z',
        end_at: '2026-12-23T00:00:00.000Z',
        timezone: 'Europe/Belgrade',
        recurrence_rule: 'FREQ=WEEKLY',
      }).id;
      const message = await listOf(id);
      expect(message.text).toContain('вт, 29 декабря, 23:00–01:00');
      expect(await tapFirst(message)).toContain('If you show a picture, show 2026-12-30.');
    });

    test('a past invitation left alone is not reported as declined', async () => {
      const past = eventService.createEvent({
        user_id: OTHER_MEMBER,
        title: 'Встреча',
        start_at: '2026-12-01T10:00:00.000Z',
        end_at: '2026-12-01T11:00:00.000Z',
        timezone: 'Europe/Belgrade',
      }).id;
      new ParticipantRepository(db).add(past, ACTOR, 'accepted');
      const own = classes();
      await executeTool(context(), 'ask_user', { question: 'Удалить?', options: ['Да'], event_ids: [past, own] });
      const report = await tapFirst(sent.at(-1)!);
      expect(report).toContain(`Kept (past, not chosen): #${past} «Встреча» (2026-12-01 11:00 local).`);
      expect(report).not.toContain('declined for the user');
    });

    test('a rule that cannot be expanded still lists the series, by its first date', async () => {
      const id = classes();
      db.run("UPDATE events SET recurrence_rule = 'FREQ=WEEKLY;BYDAY=XX' WHERE id = ?", [id]);
      expect((await listOf(id)).text).toContain(`«Занятие» — сб, 5 декабря, 12:30–15:30 · ${WHOLE}`);
    });

    test('an all-day date stored as UTC midnight keeps its calendar date west of UTC', async () => {
      user = { ...user, timezone: 'America/New_York' };
      // 20:00 on 28 December in New York.
      setSystemTime(new Date('2026-12-29T01:00:00Z'));
      const id = eventService.createEvent({
        user_id: ACTOR,
        title: 'Годовщина',
        start_at: '2000-12-28T00:00:00.000Z',
        all_day: true,
        timezone: 'America/New_York',
        recurrence_rule: 'FREQ=YEARLY',
      }).id;
      const message = await listOf(id);
      expect(message.text).toContain(`«Годовщина» — пн, 28 декабря · ${WHOLE}`);
      expect(await tapFirst(message)).toContain('(2026-12-28, all day; recurring series, every date of it)');
    });

    test('a series with no date left is past: its first date, its own button and no picture', async () => {
      const id = classes(ACTOR, 'FREQ=DAILY;INTERVAL=2;UNTIL=20261211T225959Z');
      const message = await listOf(id);
      expect(message.text).toContain(`«Занятие» — сб, 5 декабря, 12:30–15:30 · уже прошло, ${WHOLE}`);
      expect(message.buttons.map((button) => button.label)).toEqual(['🗑 Удалить прошедшие (1)', 'Отмена']);
      expect(await tapFirst(message)).toContain('Do not show a picture of a past day.');
      expect(alive(id)).toBe(false);
    });
  });
});
