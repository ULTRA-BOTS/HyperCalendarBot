import { z } from 'zod';
import { PushPayloadSchema } from '../../src/services/google/push-failure.ts';
import { jsonCodec } from '../../src/utils/json-codec.ts';

const generation = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export { GooglePushAckReceiptCodec } from './google-push-ack-receipt.ts';

export const GooglePushReconciliationReceiptCodec = jsonCodec(
  z.object({
    kind: z.literal('google_push_reconciliation'),
    version: z.literal(1),
    jobId: z.string(),
    reason: z.enum([
      'legacy_connection_unknown',
      'invalid_connection_generation',
      'target_binding_unknown',
      'connection_changed',
      'connection_unavailable',
    ]),
    attemptPhase: z.enum(['not_started', 'unknown', 'returned_on_previous_connection']),
    requiresReconciliation: z.boolean(),
    returnedDisposition: z
      .enum(['confirmed', 'newer_local_change', 'retained_for_reconciliation', 'skipped'])
      .optional(),
    payload: PushPayloadSchema,
    attemptedTarget: PushPayloadSchema.optional(),
    localVersion: z
      .object({
        revision: generation,
        bindingGeneration: generation,
        connectionGeneration: generation,
      })
      .nullable()
      .optional(),
  }),
);

/** Transport syntax is valid while account provenance is deliberately invalid. */
export const GooglePushInvalidGenerationInputCodec = jsonCodec(
  PushPayloadSchema.omit({ connectionGeneration: true }).extend({
    connectionGeneration: z.union([z.number(), z.string(), z.boolean(), z.null()]),
  }),
);
