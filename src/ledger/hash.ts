// The tamper-evident part of the ledger.
//
//   hash = SHA-256( prev_hash + canonical JSON of the record )
//
// Each record stores the hash of the one before it, so changing any old record
// changes its hash and breaks the link to every record after it.

import { createHash } from 'crypto';

export const GENESIS_HASH = 'GENESIS';

export interface LedgerFields {
  seq: number; // 1, 2, 3 ... position in the chain
  timestamp: string;
  platform: string; // "rovo" or "mcp"
  agent: string;
  user: string;
  action: string;
  input: string; // canonical JSON of the action input
  matched_rule: string;
  decision: string; // allowed | pending_approval | approved | rejected | denied | failed
  approver: string;
  outcome: string;
  jira_key: string;
  // The published policy version that made the decision. Absent on records written before policy
  // versions existed (and on fail-safe records written when no policy could be loaded). A field that
  // is absent is left out of the canonical JSON, so older records hash exactly as they always did.
  policy_version?: number;
  policy_hash?: string;
  prev_hash: string;
}

export interface LedgerRecord extends LedgerFields {
  hash: string;
}

/** JSON with object keys sorted, so the same data always gives the same text (and the same hash). */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.keys(value as object)
    .sort()
    .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`);
  return `{${entries.join(',')}}`;
}

export function computeHash(fields: LedgerFields): string {
  return createHash('sha256').update(fields.prev_hash + canonicalJson(fields)).digest('hex');
}

/** Builds the next record in the chain. `previous` is undefined for the very first record. */
export function buildRecord(entry: Omit<LedgerFields, 'seq' | 'prev_hash'>, previous?: LedgerRecord): LedgerRecord {
  const fields: LedgerFields = {
    ...entry,
    seq: previous ? previous.seq + 1 : 1,
    prev_hash: previous ? previous.hash : GENESIS_HASH,
  };
  return { ...fields, hash: computeHash(fields) };
}

/**
 * Recomputes prev_hash and hash for every record from `fromSeq` to the end, keeping their contents.
 * Used only by the dev-only "rewrite" demo, to act like an attacker with full database access
 * (and by "restore", which recomputes the original hashes once the original content is back).
 */
export function rechain(records: LedgerRecord[], fromSeq: number): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  let prev = fromSeq > 1 ? records[fromSeq - 2]?.hash ?? GENESIS_HASH : GENESIS_HASH;
  for (const record of records.filter((r) => r.seq >= fromSeq)) {
    const { hash: _old, ...rest } = record;
    const fields: LedgerFields = { ...rest, prev_hash: prev };
    const hash = computeHash(fields);
    out.push({ ...fields, hash });
    prev = hash;
  }
  return out;
}

export type VerifyResult =
  | { ok: true; count: number }
  | { ok: false; count: number; brokenAt: number; reason: string };

/** Walks the chain in order and reports the first broken link. */
export function verifyChain(records: LedgerRecord[]): VerifyResult {
  let expectedPrev = GENESIS_HASH;
  for (let i = 0; i < records.length; i++) {
    const { hash, ...fields } = records[i];
    if (fields.seq !== i + 1) {
      return { ok: false, count: records.length, brokenAt: fields.seq, reason: `expected record #${i + 1}, found #${fields.seq} (a record is missing or out of order)` };
    }
    if (fields.prev_hash !== expectedPrev) {
      return { ok: false, count: records.length, brokenAt: fields.seq, reason: 'prev_hash does not match the previous record' };
    }
    if (computeHash(fields) !== hash) {
      return { ok: false, count: records.length, brokenAt: fields.seq, reason: 'record contents were changed after it was written' };
    }
    expectedPrev = hash;
  }
  return { ok: true, count: records.length };
}
