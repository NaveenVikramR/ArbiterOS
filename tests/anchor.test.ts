import { describe, expect, it } from 'vitest';
import {
  ANCHOR_HEADER, ANCHOR_PAGE_BODY, Anchor, appendAnchorRow, checkAnchors, combineVerify, formatAnchorTime,
  parseAnchors, recordToAnchor,
} from '../src/ledger/anchor';
import { buildRecord, LedgerRecord, rechain, verifyChain } from '../src/ledger/hash';
import { extractTableRows } from '../src/policy/table';

function chain(n: number): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(buildRecord({
      timestamp: `2026-12-09T10:0${i % 10}:00.000Z`, platform: 'mcp', agent: 'Claude (self-reported)', user: 'u',
      action: 'approve_spend', input: `{"amount_inr":${i * 1000}}`, matched_rule: 'row 2', decision: 'allowed',
      approver: '', outcome: `spend ${i} approved`, jira_key: '',
    }, out[out.length - 1]));
  }
  return out;
}

const anchorFor = (r: LedgerRecord, row: number): Anchor => ({ row, anchoredAt: `t${row}`, seq: r.seq, hash: r.hash });

/** What an attacker with full database access does: edit a record, then recompute every hash after it. */
function rewrite(records: LedgerRecord[], seq: number): LedgerRecord[] {
  const edited = records.map((r) => (r.seq === seq ? { ...r, outcome: 'something else' } : r));
  return [...edited.filter((r) => r.seq < seq), ...rechain(edited, seq)];
}

describe('rechain', () => {
  it('makes an edited ledger pass the chain check again (which is why anchors are needed)', () => {
    const records = rewrite(chain(5), 3);
    expect(verifyChain(records).ok).toBe(true);
    expect(records[2].hash).not.toBe(chain(5)[2].hash);
  });

  it('gives back the exact original hashes once the original content is restored', () => {
    const original = chain(5);
    const restored = rechain(rewrite(original, 3).map((r, i) => ({ ...r, outcome: original[i].outcome })), 3);
    expect(restored.map((r) => r.hash)).toEqual(original.slice(2).map((r) => r.hash));
  });
});

describe('anchors page', () => {
  it('round-trips: append rows to the sample page, then read them back', () => {
    const records = chain(4);
    let body = appendAnchorRow(ANCHOR_PAGE_BODY, '2026-12-09 10:00 UTC', records[1]);
    body = appendAnchorRow(body, '2026-12-09 11:00 UTC', records[3]);
    const { anchors, errors } = parseAnchors(extractTableRows(body, ANCHOR_HEADER));
    expect(errors).toEqual([]);
    expect(anchors).toEqual([
      { row: 1, anchoredAt: '2026-12-09 10:00 UTC', seq: 2, hash: records[1].hash },
      { row: 2, anchoredAt: '2026-12-09 11:00 UTC', seq: 4, hash: records[3].hash },
    ]);
  });

  it('reports rows it cannot read instead of skipping them silently', () => {
    const { anchors, errors } = parseAnchors([['t', 'twelve', 'abc'], ['t', '#3', 'not-a-hash']]);
    expect(anchors).toEqual([]);
    expect(errors).toEqual([
      'row 1: record "twelve" is not a record number',
      'row 2: hash is not a 64-character SHA-256 hash',
    ]);
  });

  it('formats the time shown on the page', () => {
    expect(formatAnchorTime('2026-12-09T10:05:33.120Z')).toBe('2026-12-09 10:05 UTC');
  });
});

describe('recordToAnchor', () => {
  it('picks the newest record only when it is not anchored yet', () => {
    const records = chain(3);
    expect(recordToAnchor([], [])).toBeNull();
    expect(recordToAnchor(records, [])?.seq).toBe(3);
    expect(recordToAnchor(records, [anchorFor(records[1], 1)])?.seq).toBe(3);
    expect(recordToAnchor(records, [anchorFor(records[2], 1)])).toBeNull(); // a duplicate trigger run adds nothing
  });
});

describe('checkAnchors + combineVerify', () => {
  const original = chain(6);
  const anchors = [anchorFor(original[1], 1), anchorFor(original[3], 2)]; // anchored #2 and #4

  it('intact: every anchor matches, and says which records are newer than the last anchor', () => {
    const result = combineVerify(verifyChain(original), checkAnchors(original, anchors));
    expect(result).toMatchObject({ level: 'intact', ok: true, brokenAt: null });
    expect(result.message).toContain('Anchors: 2 checked, and record #4 matches the latest anchor (written t2)');
    expect(result.message).toContain('Records #5 to #6 are newer than the latest anchor');
  });

  it('catches a rewrite that the hash chain alone misses, and narrows down where it happened', () => {
    const rewritten = rewrite(original, 3);
    const result = combineVerify(verifyChain(rewritten), checkAnchors(rewritten, anchors));
    expect(verifyChain(rewritten).ok).toBe(true);
    expect(result).toMatchObject({ level: 'broken', ok: false, brokenAt: 3 });
    expect(result.message).toContain('Ledger REWRITTEN');
    expect(result.message).toContain('a record between #3 and #4 was changed');
    expect(result.message).toContain('Records #3 to #6 can no longer be trusted');
  });

  it('catches records deleted from the end', () => {
    const truncated = original.slice(0, 3); // anchor #4 now points past the end
    const result = combineVerify(verifyChain(truncated), checkAnchors(truncated, anchors));
    // Only #2 can still be confirmed by an anchor, so #3 is untrusted too.
    expect(result).toMatchObject({ level: 'broken', ok: false, brokenAt: 3 });
    expect(result.message).toContain('records were deleted');
    expect(result.message).toContain('Record #3 can no longer be trusted');
  });

  it('a plain edit is still reported by the chain check first', () => {
    const edited = original.map((r) => (r.seq === 5 ? { ...r, outcome: 'changed' } : r));
    const result = combineVerify(verifyChain(edited), checkAnchors(edited, anchors));
    expect(result).toMatchObject({ level: 'broken', brokenAt: 5 });
    expect(result.message).toContain('BROKEN at record #5');
  });

  it('no anchors yet, or anchors unreadable: not broken, but says so plainly', () => {
    expect(combineVerify(verifyChain(original), checkAnchors(original, [])).message).toContain('No anchors yet');
    const warning = combineVerify(verifyChain(original), { status: 'unreadable', reason: 'page not found' });
    expect(warning).toMatchObject({ level: 'warning', ok: true });
    expect(warning.message).toContain('WARNING: the anchors could not be checked (page not found)');
  });
});
