// test/helpers/env-tz-probe.test.ts
// Probe for GH-685, also run by test/helpers/env.test.ts right after other test files in one
// `bun test` process: an in-process TZ change must still reach Date.
import { expect, test } from 'bun:test';

test('process.env.TZ set in-process reaches Date', () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = 'Asia/Tokyo';
    expect(new Date('2026-01-01T00:00:00Z').getHours()).toBe(9);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});
