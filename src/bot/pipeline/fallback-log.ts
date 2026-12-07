// src/bot/pipeline/fallback-log.ts
// Durable record of a message that a fast path (a pending-input handler or a stored intent) could not handle
// and handed on to the AI agent. The user never sees the hand-off; these rows are what intent and parser
// improvements are planned from.

import type { ActionLogRepository } from '../../database/repositories/action-log.repository.ts';
import { cmdLogger } from '../../utils/logger.ts';

/** `input_fallback`: a pending-input handler (typed time, duration). `intent_fallback`: a stored intent rule. */
export type FallbackKind = 'input_fallback' | 'intent_fallback';

export interface FallbackRecord {
  kind: FallbackKind;
  /** The handler name (`propose_time`, `default_duration`) or the intent's canonical name. */
  source: string;
  userId: number;
  chatId: number;
  messageId?: number;
  /** The message text; only its first 200 characters are kept, as for `intent_match` rows. */
  text: string;
  /** Machine-readable cause: `unparsed_time`, `ABSTAIN`, `invalid_workflow`, a tool error code… */
  reason: string;
  /** Optional detail (an intent id, a tool error text), cut to 500 characters. */
  detail?: string;
}

const MAX_INPUT = 200;
const MAX_DETAIL = 500;

/** Logs the hand-off and stores it in `user_action_log` with `success = 0`; a failed write is logged, never thrown. */
export function recordFallback(repo: ActionLogRepository | undefined, record: FallbackRecord): void {
  cmdLogger.info(
    { kind: record.kind, source: record.source, reason: record.reason, userId: record.userId, chatId: record.chatId },
    'Fast path could not handle the message, handed to the AI agent',
  );
  if (!repo) return;
  try {
    repo.insert({
      user_id: record.userId,
      chat_id: record.chatId,
      action_type: record.kind,
      action_name: record.source,
      message_id: record.messageId,
      input_summary: record.text.slice(0, MAX_INPUT),
      result_summary: record.reason,
      metadata: record.detail ? JSON.stringify({ detail: record.detail.slice(0, MAX_DETAIL) }) : undefined,
      success: false,
    });
  } catch (err: unknown) {
    cmdLogger.error({ err, kind: record.kind, source: record.source }, 'Failed to store a fast-path fallback');
  }
}
