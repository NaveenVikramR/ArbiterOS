// A short lock per vendor, so two spends for the same vendor are checked one after the other.
//
// Same idea as claim() in approvals/pending.ts: the database does the hard part.
//   - Taking the lock = INSERT a row keyed by the vendor. If a row is already there, the
//     primary key rejects the INSERT, so only one call can hold the lock.
//   - Releasing it = DELETE that row (only if we are still the holder).
//   - If a call crashes while holding the lock, the row expires after LOCK_SECONDS and the
//     next call clears it.

import { randomUUID } from 'crypto';
import { sql } from '@forge/sql';
import { insertOnce } from './insertOnce';
import { ensureSchema } from './schema';

export const LOCK_SECONDS = 60; // longer than a Forge function can run, so a live holder never loses it
const ATTEMPTS = 10;
const WAIT_MS = 300; // up to about 3 seconds of waiting in total

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Vendor names are matched trimmed and case-insensitive, the same way the split-spend check matches them. */
export function lockKey(vendor: string): string {
  return vendor.trim().toLowerCase().slice(0, 200);
}

/** Takes the lock and returns a function that releases it, or null if it stayed busy. */
export async function lockVendor(vendor: string): Promise<(() => Promise<void>) | null> {
  await ensureSchema();
  const key = lockKey(vendor);
  const holder = randomUUID();

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    // Clear a lock left behind by a call that crashed.
    await sql.prepare('DELETE FROM spend_locks WHERE lock_key = ? AND expires_at < ?').bindParams(key, Date.now()).execute();
    // A failed insert with the row present means someone else holds the lock (see db/insertOnce.ts).
    const insert = await insertOnce(
      () => sql.prepare('INSERT INTO spend_locks (lock_key, holder, expires_at) VALUES (?, ?, ?)')
        .bindParams(key, holder, Date.now() + LOCK_SECONDS * 1000).execute(),
      async () => (await sql.prepare('SELECT lock_key FROM spend_locks WHERE lock_key = ?').bindParams(key).execute()).rows.length > 0
    );
    if (insert === 'inserted') {
      return async () => {
        await sql.prepare('DELETE FROM spend_locks WHERE lock_key = ? AND holder = ?').bindParams(key, holder).execute();
      };
    }
    await wait(WAIT_MS); // someone else holds it; wait for them to finish
  }
  return null;
}
