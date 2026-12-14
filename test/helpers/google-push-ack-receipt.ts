import { z } from 'zod';
import { jsonCodec } from '../../src/utils/json-codec.ts';

const generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const ackOutcome = z.enum([
  'synced',
  'newer_local_change',
  'deleted',
  'connection_changed',
  'binding_changed',
  'superseded',
  'missing',
  'external_id_unknown',
  'external_calendar_unknown',
  'deletion_binding_changed',
  'participation_changed',
  'delete_not_attempted',
]);

/** Concrete receipts asserted by the Google push boundary fixtures. */
export const GooglePushAckReceiptCodec = jsonCodec(
  z.object({
    kind: z.literal('google_push_ack'),
    version: z.literal(1),
    outcome: ackOutcome,
    requiresReconciliation: z.boolean(),
    targetKind: z.enum(['owner', 'participant']).optional(),
    connectionGeneration: generation.nullable(),
    originalConnectionGeneration: generation.nullable().optional(),
    revision: generation.optional(),
    bindingGeneration: generation.optional(),
    calendarId: z.string().nullable().optional(),
    previousGoogleEventId: z.string().nullable().optional(),
    originalGoogleEventId: z.string().nullable().optional(),
    originalCalendarId: z.string().nullable().optional(),
    localOutcome: ackOutcome.optional(),
    localState: z.enum(['missing', 'soft_deleted', 'cancelled', 'not_pending']).optional(),
    observedConnectionGeneration: generation.nullable().optional(),
    observedBindingGeneration: generation.optional(),
    observedMappingId: generation.optional(),
    observedCalendarId: z.string().nullable().optional(),
    targetProvenance: z
      .enum([
        'observed_binding_on_original_connection',
        'observed_mapping_without_original_binding',
        'observed_after_caller_enqueue',
      ])
      .optional(),
  }),
);
