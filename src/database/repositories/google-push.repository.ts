import type { Database } from 'bun:sqlite';
import type { CalendarEvent } from '../types.ts';

/** Internal snapshot: payload, target binding and credential generation come from one SQLite read. */
export interface GooglePushSnapshot extends CalendarEvent {
  google_push_revision: number;
  google_binding_generation: number;
  google_connection_generation: number;
}

export type GooglePushBinding = Pick<
  GooglePushSnapshot,
  | 'id'
  | 'user_id'
  | 'google_event_id'
  | 'google_calendar_id'
  | 'google_binding_generation'
  | 'google_connection_generation'
>;

type PushAckOutcome =
  | 'synced'
  | 'newer_local_change'
  | 'deleted'
  | 'connection_changed'
  | 'binding_changed'
  | 'superseded'
  | 'missing';

interface GooglePushAcknowledgement {
  outcome: PushAckOutcome;
  requiresReconciliation: boolean;
}

interface ConfirmedGoogleCopy {
  id: string;
  calendarId: string;
  etag?: string;
}

/**
 * A successful external write is evidence about the snapshot sent, not the current event.
 * The caller records its receipt inside the same transaction as any link/status change.
 */
export class GooglePushRepository {
  constructor(private db: Database) {}

  getBinding(eventId: number, userId: number): GooglePushBinding | null {
    return this.db
      .query<GooglePushBinding, [number, number]>(
        `SELECT e.id, e.user_id, e.google_event_id, e.google_calendar_id,
          e.google_binding_generation, u.google_connection_generation
         FROM events e JOIN users u ON u.telegram_id = e.user_id
         WHERE e.id = ? AND e.user_id = ? AND (e.owner_type IS NULL OR e.owner_type = 'user')`,
      )
      .get(eventId, userId);
  }

  getSnapshot(eventId: number, userId: number): GooglePushSnapshot | null {
    return this.db
      .query<GooglePushSnapshot, [number, number]>(
        `SELECT e.*, u.google_connection_generation
         FROM events e JOIN users u ON u.telegram_id = e.user_id
         WHERE e.id = ? AND e.user_id = ? AND (e.owner_type IS NULL OR e.owner_type = 'user')`,
      )
      .get(eventId, userId);
  }

  findPending(eventId: number, userId: number): GooglePushSnapshot | null {
    const event = this.getSnapshot(eventId, userId);
    return event && !event.is_deleted && !event.is_cancelled && event.sync_status === 'pending_push' ? event : null;
  }

  /** A lookup may await Google, but a discarded connection/target must not start another write. */
  mayWrite(snapshot: GooglePushSnapshot): boolean {
    const current = this.getSnapshot(snapshot.id, snapshot.user_id);
    return Boolean(
      current &&
        !current.is_deleted &&
        !current.is_cancelled &&
        current.sync_status === 'pending_push' &&
        this.sameConnection(snapshot, current) &&
        this.sameBinding(snapshot, current),
    );
  }

  private sameConnection(snapshot: GooglePushSnapshot, current: GooglePushSnapshot): boolean {
    return current.google_connection_generation === snapshot.google_connection_generation;
  }

  private sameBinding(snapshot: GooglePushSnapshot, current: GooglePushSnapshot): boolean {
    return (
      current.google_binding_generation === snapshot.google_binding_generation &&
      current.google_calendar_id === snapshot.google_calendar_id &&
      current.google_event_id === snapshot.google_event_id
    );
  }

  private outcome(snapshot: GooglePushSnapshot, current: GooglePushSnapshot | null): PushAckOutcome {
    if (!current) return 'missing';
    if (!this.sameConnection(snapshot, current)) return 'connection_changed';
    if (!this.sameBinding(snapshot, current)) return 'binding_changed';
    if (current.is_deleted || current.is_cancelled) return 'deleted';
    if (current.sync_status === 'local_only') return 'superseded';
    if (current.google_push_revision !== snapshot.google_push_revision) return 'newer_local_change';
    if (current.sync_status !== 'pending_push' || current.google_etag !== snapshot.google_etag) return 'superseded';
    return 'synced';
  }

  acknowledgeDeletion(
    snapshot: GooglePushSnapshot,
    removeLocal: () => void,
    record: (acknowledgement: GooglePushAcknowledgement) => void,
  ): GooglePushAcknowledgement {
    return this.db
      .transaction(() => {
        const outcome = this.outcome(snapshot, this.getSnapshot(snapshot.id, snapshot.user_id));
        if (outcome === 'synced') removeLocal();
        const acknowledgement = { outcome, requiresReconciliation: outcome !== 'synced' };
        record(acknowledgement);
        return acknowledgement;
      })
      .immediate();
  }

  acknowledge(
    snapshot: GooglePushSnapshot,
    copy: ConfirmedGoogleCopy,
    record: (acknowledgement: GooglePushAcknowledgement) => void,
  ): GooglePushAcknowledgement {
    return this.db
      .transaction(() => {
        const outcome = this.outcome(snapshot, this.getSnapshot(snapshot.id, snapshot.user_id));
        const acknowledgement = {
          outcome,
          requiresReconciliation: outcome !== 'synced' && outcome !== 'newer_local_change',
        };
        if (outcome === 'synced') {
          this.db
            .query(
              `UPDATE events SET google_event_id = ?, google_calendar_id = ?, google_etag = COALESCE(?, google_etag),
               sync_status = 'synced', last_synced_at = ?, updated_at = datetime('now')
             WHERE id = ? AND user_id = ?`,
            )
            .run(
              copy.id,
              snapshot.google_event_id ? snapshot.google_calendar_id : copy.calendarId,
              copy.etag ?? null,
              new Date().toISOString(),
              snapshot.id,
              snapshot.user_id,
            );
        } else if (!snapshot.google_event_id && (outcome === 'newer_local_change' || outcome === 'deleted')) {
          // Keep the confirmed external identity, including on a soft-deleted tombstone.
          // Do not settle a later edit, resurrect the event, or claim its Google deletion happened.
          this.db
            .query(
              `UPDATE events SET google_event_id = ?, google_calendar_id = ?, google_etag = COALESCE(?, google_etag)
             WHERE id = ? AND user_id = ?`,
            )
            .run(copy.id, copy.calendarId, copy.etag ?? null, snapshot.id, snapshot.user_id);
        }
        record(acknowledgement);
        return acknowledgement;
      })
      .immediate();
  }
}
