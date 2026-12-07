import { describe, expect, it } from 'vitest';
import { buildRecord, canonicalJson, computeHash, GENESIS_HASH, LedgerRecord, verifyChain } from '../src/ledger/hash';

function entry(n: number) {
  return {
    timestamp: `2026-12-07T10:00:0${n}.000Z`,
    platform: 'rovo',
    agent: 'Rovo agent test',
    user: 'user-1',
    action: 'approve_spend',
    input: canonicalJson({ vendor: 'Acme Cloud', amount_inr: 1000 * n, purpose: 'licences' }),
    matched_rule: 'row 2: approve_spend | amount_inr <= 100000 | LOW | -',
    decision: 'allowed',
    approver: '-',
    outcome: 'spend recorded',
    jira_key: '-',
  };
}

function buildChain(length: number): LedgerRecord[] {
  const chain: LedgerRecord[] = [];
  for (let n = 1; n <= length; n++) chain.push(buildRecord(entry(n), chain[chain.length - 1]));
  return chain;
}

describe('canonicalJson', () => {
  it('gives the same text whatever the key order', () => {
    expect(canonicalJson({ b: 1, a: { d: 2, c: 3 } })).toBe(canonicalJson({ a: { c: 3, d: 2 }, b: 1 }));
    expect(canonicalJson({ b: 1, a: [2, 1] })).toBe('{"a":[2,1],"b":1}');
  });

  it('leaves out undefined fields', () => {
    expect(canonicalJson({ a: 1, reason: undefined })).toBe('{"a":1}');
  });
});

describe('hash chain', () => {
  it('links each record to the one before it', () => {
    const chain = buildChain(3);
    expect(chain.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(chain[0].prev_hash).toBe(GENESIS_HASH);
    expect(chain[1].prev_hash).toBe(chain[0].hash);
    expect(chain[2].prev_hash).toBe(chain[1].hash);
    expect(chain[0].hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('hash = SHA-256(prev_hash + canonical JSON of the record)', () => {
    const [first] = buildChain(1);
    const { hash, ...fields } = first;
    expect(computeHash(fields)).toBe(hash);
  });

  it('verifies an untouched chain', () => {
    expect(verifyChain(buildChain(5))).toEqual({ ok: true, count: 5 });
    expect(verifyChain([])).toEqual({ ok: true, count: 0 });
  });

  it('catches an edited record and names it', () => {
    const chain = buildChain(5);
    chain[2] = { ...chain[2], input: canonicalJson({ vendor: 'Acme Cloud', amount_inr: 1, purpose: 'licences' }) };
    expect(verifyChain(chain)).toMatchObject({ ok: false, brokenAt: 3, reason: 'record contents were changed after it was written' });
  });

  it('catches an edit even if the attacker also recomputes that record hash', () => {
    const chain = buildChain(5);
    const { hash: _old, ...fields } = { ...chain[1], outcome: 'nothing happened' };
    chain[1] = { ...fields, hash: computeHash(fields) };
    // Record 2 now looks valid on its own, but record 3 still points at the old hash.
    expect(verifyChain(chain)).toMatchObject({ ok: false, brokenAt: 3, reason: 'prev_hash does not match the previous record' });
  });

  it('catches a deleted record', () => {
    const chain = buildChain(4);
    chain.splice(1, 1);
    expect(verifyChain(chain)).toMatchObject({ ok: false, brokenAt: 3 });
  });
});
