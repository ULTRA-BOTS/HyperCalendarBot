// test/helpers/env.ts

/** `bun test` runs in UTC when it was started without TZ; process.env then has no TZ key. */
const BUN_TEST_DEFAULT_TZ = 'UTC';

/**
 * Restore process.env to a saved copy IN PLACE.
 *
 * Never reassign process.env itself (to a `{ ...saved }` copy): that replaces Bun's live
 * environment object with a plain one for the rest of the `bun test` process, so a later
 * `process.env.TZ = ...` in any other test file no longer reaches `Date` (GH-685). This removes
 * the keys added since the snapshot and re-assigns the saved values on the live object instead.
 *
 * TZ is the one key that is not deleted: removing it makes Bun fall back to the host's system
 * zone, not to the UTC that `bun test` started in, so it is set back to UTC instead.
 */
export function restoreEnv(saved: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(process.env)) {
    if (Object.hasOwn(saved, key)) continue;
    if (key === 'TZ') process.env.TZ = BUN_TEST_DEFAULT_TZ;
    else delete process.env[key];
  }
  for (const [key, value] of Object.entries(saved)) {
    if (value !== undefined && process.env[key] !== value) process.env[key] = value;
  }
}
