// Reads and writes ledger records in Forge SQL. The hashing itself lives in hash.ts.

import { sql } from '@forge/sql';
import { ensureSchema } from '../db/schema';
import { LedgerEntry } from '../governed';
import { buildRecord, LedgerRecord, verifyChain, VerifyResult } from './hash';

interface LedgerRow extends Omit<LedgerRecord, 'user'> {
  user_id: string;
}

function toRecord(row: LedgerRow): LedgerRecord {
  const { user_id, ...rest } = row;
  return { ...rest, seq: Number(rest.seq), user: user_id };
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
    try {
      await sql
        .prepare(
          `INSERT INTO ledger (seq, timestamp, platform, agent, user_id, action, input, matched_rule,
             decision, approver, outcome, jira_key, prev_hash, hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bindParams(
          record.seq, record.timestamp, record.platform, record.agent, record.user, record.action, record.input,
          record.matched_rule, record.decision, record.approver, record.outcome, record.jira_key,
          record.prev_hash, record.hash
        )
        .execute();
      return { seq: record.seq };
    } catch (error) {
      const duplicate = String((error as Error)?.message ?? error).toLowerCase().includes('duplicate');
      if (!duplicate || attempt === 3) throw error;
    }
  }
  throw new Error('unreachable');
}

export async function readLedger(): Promise<LedgerRecord[]> {
  await ensureSchema();
  const result = await sql.prepare<LedgerRow>('SELECT * FROM ledger ORDER BY seq ASC').execute();
  return result.rows.map(toRecord);
}

export async function verifyLedger(): Promise<VerifyResult> {
  return verifyChain(await readLedger());
}

/**
 * DEV-ONLY demo: rewrites one record's outcome in place WITHOUT recomputing its hash.
 * The caller (index.ts) checks the environment first.
 */
export async function setOutcomeUnsafe(seq: number, change: (outcome: string) => string): Promise<string | null> {
  await ensureSchema();
  const result = await sql.prepare<LedgerRow>('SELECT * FROM ledger WHERE seq = ?').bindParams(seq).execute();
  if (!result.rows[0]) return null;
  const outcome = change(result.rows[0].outcome);
  await sql.prepare('UPDATE ledger SET outcome = ? WHERE seq = ?').bindParams(outcome, seq).execute();
  return outcome;
}
