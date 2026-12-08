import { describe, expect, it } from 'vitest';
import { buildRecord, LedgerRecord } from '../src/ledger/hash';
import { parsePolicy } from '../src/policy/parser';
import { combineVerify } from '../src/ledger/anchor';
import { policyView, runsView } from '../src/ui/data';

function records(n: number): LedgerRecord[] {
  const out: LedgerRecord[] = [];
  for (let i = 1; i <= n; i++) {
    out.push(buildRecord({
      timestamp: '2026-12-08T10:00:00.000Z', platform: 'rovo', agent: 'a', user: 'u', action: 'create_vendor',
      input: '{}', matched_rule: 'row 1', decision: 'allowed', approver: '', outcome: 'ok', jira_key: '',
    }, out[out.length - 1]));
  }
  return out;
}

describe('runsView', () => {
  it('lists newest first and trusts every record when the chain is intact', () => {
    const view = runsView(records(3), combineVerify({ ok: true, count: 3 }, { status: 'none' }));
    expect(view.level).toBe('intact');
    expect(view.runs.map((r) => r.record)).toEqual(['#3', '#2', '#1']);
    expect(view.runs.every((r) => r.trusted)).toBe(true);
  });

  it('marks the broken record and everything after it as untrusted', () => {
    const view = runsView(records(4), combineVerify({ ok: false, count: 4, brokenAt: 3, reason: 'changed' }, { status: 'none' }));
    expect(view.level).toBe('broken');
    expect(view.message).toContain('BROKEN at record #3');
    expect(view.runs.map((r) => [r.record, r.trusted])).toEqual([['#4', false], ['#3', false], ['#2', true], ['#1', true]]);
  });

  it('shows at most 50 runs but reports the true total', () => {
    const view = runsView(records(55), combineVerify({ ok: true, count: 55 }, { status: 'none' }));
    expect(view.runs).toHaveLength(50);
    expect(view.total).toBe(55);
  });
});

describe('policyView', () => {
  it('shows conditions readably and lists bad rows', () => {
    const policy = parsePolicy(
      [
        ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
        ['create_vendor', 'always', 'LOW', ''],
        ['approve_spend', 'amount_inr >> 5', 'LOW', ''],
        ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
      ],
      ['create_vendor', 'approve_spend', 'grant_system_access', 'publish_vendor_page']
    );
    const view = policyView(policy, 'https://example.test/wiki/policy');
    expect(view.rules.map((r) => r.condition)).toEqual(['amount_inr > 100000', 'always', '(no other rule matched)']);
    expect(view.rules[1].approver).toBe('-');
    expect(view.errors).toHaveLength(1);
    expect(view.errors[0].row).toBe(3);
  });
});
