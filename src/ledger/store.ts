// Reads and writes ledger records in Forge SQL. The hashing itself lives in hash.ts.

import { sql } from '@forge/sql';
import { insertOnce } from '../db/insertOnce';
import { ensureSchema } from '../db/schema';
import { LedgerEntry } from '../governed';
import { buildRecord, LedgerRecord, rechain } from './hash';

interface LedgerRow extends Omit<LedgerRecord, 'user'> {
  user_id: string;
}

function toRecord(row: LedgerRow): LedgerRecord {
  const { user_id, policy_version, policy_hash, ...rest } = row as LedgerRow & { policy_version: number | null; policy_hash: string | null };
  const record: LedgerRecord = { ...rest, seq: Number(rest.seq), user: user_id };
  // Older records have NULL here. Leaving the field out keeps their hash exactly as it was written.
  if (policy_version !== null && policy_version !== undefined) record.policy_version = Number(policy_version);
  if (policy_hash !== null && policy_hash !== undefined) record.policy_hash = policy_hash;
  return record;
}

async function lastRecord(): Promise<LedgerRecord | undefined> {
  const result = await sql.prepare<LedgerRow>('SELECT * FROM ledger ORDER BY seq DESC LIMIT 1').execute();
  return result.rows[0] ? toRecord(result.rows[0]) : undefined;
}

export async function appendLedger(entry: LedgerEntry): Promise<{ seq: number }> {
  await ensureSchema();
  // Retry a few times in case another call wrote the same seq a moment earlier.
  for (let attempt = 1; attempt <= 3; attempt++) {
    const record = buildRecord({ ...entry, timestamp: new Date().toISOString() }, await lastRecord());
    // If another call wrote this seq a moment earlier, the insert fails and this call retries with the
    // next seq (see db/insertOnce.ts for why that is checked by looking the seq up).
    const insert = await insertOnce(
      () => sql
        .prepare(
          `INSERT INTO ledger (seq, timestamp, platform, agent, user_id, action, input, matched_rule,
             decision, approver, outcome, jira_key, policy_version, policy_hash, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bindParams(
          record.seq, record.timestamp, record.platform, record.agent, record.user, record.action, record.input,
          record.matched_rule, record.decision, record.approver, record.outcome, record.jira_key,
          record.policy_version ?? null, record.policy_hash ?? null, record.prev_hash, record.hash
        )
        .execute(),
      async () => (await sql.prepare('SELECT seq FROM ledger WHERE seq = ?').bindParams(record.seq).execute()).rows.length > 0
    );
    if (insert === 'inserted') return { seq: record.seq };
  }
  throw new Error('could not write the ledger record: three other calls took the next record number first');
}

export async function readLedger(): Promise<LedgerRecord[]> {
  await ensureSchema();
  const result = await sql.prepare<LedgerRow>('SELECT * FROM ledger ORDER BY seq ASC').execute();
  return result.rows.map(toRecord);
}

/** Records written after `since`: enough for the split-spend and behaviour checks (24 hours). */
export async function readLedgerSince(since: Date): Promise<LedgerRecord[]> {
  await ensureSchema();
  const result = await sql
    .prepare<LedgerRow>('SELECT * FROM ledger WHERE timestamp > ? ORDER BY seq ASC')
    .bindParams(since.toISOString())
    .execute();
  return result.rows.map(toRecord);
}

/**
 * DEV-ONLY demo: changes one record's outcome directly in the database.
 * - recomputeHashes = false: the hash is NOT updated, so the hash chain catches it.
 * - recomputeHashes = true: every hash from that record on is recomputed, like an attacker with full
 *   database access. The chain then looks fine; only the anchors catch it.
 * The caller (index.ts) checks the environment first.
 */
export async function tamperUnsafe(
  seq: number, change: (outcome: string) => string, recomputeHashes: boolean
): Promise<string | null> {
  const records = await readLedger();
  const target = records.find((r) => r.seq === seq);
  if (!target) return null;
  const edited = records.map((r) => (r.seq === seq ? { ...r, outcome: change(r.outcome) } : r));
  const rowsToWrite = recomputeHashes ? rechain(edited, seq) : edited.filter((r) => r.seq === seq);
  for (const r of rowsToWrite) {
    await sql.prepare('UPDATE ledger SET outcome = ?, prev_hash = ?, hash = ? WHERE seq = ?')
      .bindParams(r.outcome, r.prev_hash, r.hash, r.seq).execute();
  }
  return change(target.outcome);
}
