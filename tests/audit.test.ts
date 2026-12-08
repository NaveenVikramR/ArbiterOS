import { describe, expect, it } from 'vitest';
import {
  describeVerify, filterRecords, restoredOutcome, tamperAllowed, tamperedOutcome, TAMPER_MARKER, toAuditView,
} from '../src/ledger/audit';
import { buildRecord, canonicalJson, LedgerRecord, verifyChain } from '../src/ledger/hash';

const ENTRIES = [
  { action: 'create_vendor', decision: 'allowed', input: { name: 'Acme Cloud' }, outcome: 'Vendor Acme Cloud created', jira_key: '' },
  { action: 'approve_spend', decision: 'pending_approval', input: { vendor: 'Acme Cloud', amount_inr: 240000 }, outcome: 'waiting for approval', jira_key: 'AGENTGATE-1' },
  { action: 'approve_spend', decision: 'approved', input: { vendor: 'Acme Cloud', amount_inr: 240000 }, outcome: 'Spend approved', jira_key: 'AGENTGATE-1' },
  { action: 'create_vendor', decision: 'allowed', input: { name: 'Nimbus Analytics' }, outcome: 'Vendor Nimbus Analytics created', jira_key: '' },
  { action: 'approve_spend', decision: 'rejected', input: { vendor: 'Nimbus Analytics', amount_inr: 500000 }, outcome: 'rejected, not executed. Reason: Budget frozen until Q1', jira_key: 'AGENTGATE-2' },
];

function chain(): LedgerRecord[] {
  const records: LedgerRecord[] = [];
  for (const e of ENTRIES) {
    records.push(buildRecord({
      timestamp: '2026-12-08T10:00:00.000Z', platform: 'rovo', agent: 'Rovo agent x', user: 'user-1',
      action: e.action, input: canonicalJson(e.input), matched_rule: 'row 1', decision: e.decision,
      approver: '', outcome: e.outcome, jira_key: e.jira_key,
    }, records[records.length - 1]));
  }
  return records;
}

describe('filterRecords', () => {
  it('returns newest first', () => {
    expect(filterRecords(chain(), {}).map((r) => r.seq)).toEqual([5, 4, 3, 2, 1]);
  });

  it('filters by action and decision', () => {
    expect(filterRecords(chain(), { action: 'approve_spend', decision: 'rejected' }).map((r) => r.seq)).toEqual([5]);
  });

  it('finds a vendor name inside the stored input, case-insensitive', () => {
    expect(filterRecords(chain(), { text: 'nimbus' }).map((r) => r.seq)).toEqual([5, 4]);
  });

  it('finds every record about one approval item', () => {
    expect(filterRecords(chain(), { text: 'AGENTGATE-1' }).map((r) => r.seq)).toEqual([3, 2]);
  });

  it('applies the limit; 0 or nonsense means the default', () => {
    expect(filterRecords(chain(), { limit: 2 })).toHaveLength(2);
    expect(filterRecords(chain(), { limit: -3 })).toHaveLength(1);
    expect(filterRecords(chain(), { limit: 0 })).toHaveLength(5);
    expect(filterRecords(chain(), { limit: Number('abc') })).toHaveLength(5);
  });
});

describe('toAuditView', () => {
  it('gives each record a citable ID and a short hash', () => {
    const view = toAuditView(chain()[2]);
    expect(view.record).toBe('#3');
    expect(view.hash).toHaveLength(12);
    expect(view.approver).toBe('-');
  });
});

describe('describeVerify', () => {
  it('says how many records are intact', () => {
    expect(describeVerify({ ok: true, count: 5 })).toBe('Ledger intact: all 5 records verified (hash chain #1 to #5).');
    expect(describeVerify({ ok: true, count: 0 })).toContain('empty');
  });

  it('names the broken record', () => {
    expect(describeVerify({ ok: false, count: 5, brokenAt: 3, reason: 'record contents were changed after it was written' }))
      .toContain('BROKEN at record #3');
  });
});

describe('tamper demo', () => {
  it('a tampered record is caught by verify, and restoring it fixes the chain', () => {
    const records = chain();
    records[2] = { ...records[2], outcome: tamperedOutcome(records[2].outcome) };
    expect(verifyChain(records)).toMatchObject({ ok: false, brokenAt: 3 });

    records[2] = { ...records[2], outcome: restoredOutcome(records[2].outcome) };
    expect(verifyChain(records)).toEqual({ ok: true, count: 5 });
  });

  it('tampering twice does not stack the marker; restoring an untouched record changes nothing', () => {
    expect(tamperedOutcome(tamperedOutcome('x'))).toBe('x' + TAMPER_MARKER);
    expect(restoredOutcome('x')).toBe('x');
  });

  it('is only allowed in development', () => {
    expect(tamperAllowed('DEVELOPMENT')).toBe(true);
    expect(tamperAllowed('PRODUCTION')).toBe(false);
    expect(tamperAllowed('STAGING')).toBe(false);
    expect(tamperAllowed(undefined)).toBe(false);
  });
});
