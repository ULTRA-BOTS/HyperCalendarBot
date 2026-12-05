import { UnrecoverableError } from 'bullmq';

export interface GoogleDeleteTarget {
  googleEventId: string;
  calendarId: string;
}

/** A current mapping is evidence, not permission to choose another DELETE target. */
export function capturedGoogleDeleteTarget(
  value: { googleEventId?: string; calendarId?: string | null } | undefined,
): GoogleDeleteTarget | null {
  if (
    typeof value?.googleEventId !== 'string' ||
    value.googleEventId.length === 0 ||
    typeof value.calendarId !== 'string' ||
    value.calendarId.length === 0
  ) {
    return null;
  }
  return { googleEventId: value.googleEventId, calendarId: value.calendarId };
}

export class UnprovenGoogleDeleteTargetError extends UnrecoverableError {
  constructor() {
    super('Google delete has no proven original target; retained for reconciliation');
  }
}
