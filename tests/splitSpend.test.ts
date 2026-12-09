import { describe, expect, it, vi } from 'vitest';
import { ACTION_NAMES } from '../src/actions/definitions';
import { governedExecute, GovernedDeps, LedgerEntry } from '../src/governed';
import { LedgerRecord } from '../src/ledger/hash';
import { decide } from '../src/policy/matcher';
import { parsePolicy } from '../src/policy/parser';
import { replayLedger } from '../src/policy/replay';
import { checkSplitSpend, recentAutoSpends } from '../src/policy/splitSpend';

const POLICY = parsePolicy(
  [
    ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
    ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
    ['grant_system_access', 'access_level = write', 'BLOCK', '-'],
    ['grant_system_access', 'access_level = read', 'LOW', '-'],
    ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
  ],
  [...ACTION_NAMES]
);

const NOW = new Date('2026-12-09T12:00:00Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000).toISOString();

function record(seq: number, decision: string, input: Record<string, unknown>, timestamp: string, action = 'approve_spend'): LedgerRecord {
  return {
    seq, timestamp, platform: 'mcp', agent: 'test', user: 'u', action, input: JSON.stringify(input),
    matched_rule: 'row 2', decision, approver: '-', outcome: '-', jira_key: '-', prev_hash: 'x', hash: 'y',
  };
}
const spend = (vendor: string, amount: number) => ({ vendor, amount_inr: amount, purpose: 'printing' });

describe('recentAutoSpends', () => {
  it('counts only this vendor’s spends that ran without approval in the last 24 hours', () => {
    const history = [
      record(1, 'allowed', spend('Zephyr Print Services', 90000), hoursAgo(30)), // too old
      record(2, 'allowed', spend('zephyr print services ', 60000), hoursAgo(5)), // same vendor, other spelling
      record(3, 'approved', spend('Zephyr Print Services', 200000), hoursAgo(4)), // a person approved it
      record(4, 'pending_approval', spend('Zephyr Print Services', 150000), hoursAgo(3)), // never ran
      record(5, 'allowed', spend('Acme Cloud', 70000), hoursAgo(2)), // other vendor
      record(6, 'allowed', spend('Zephyr Print Services', 30000), hoursAgo(1)),
    ];
    expect(recentAutoSpends(history, 'Zephyr Print Services', NOW)).toEqual({ total: 90000, records: [2, 6] });
  });
});

describe('checkSplitSpend', () => {
  const input = spend('Zephyr Print Services', 99000);
  const low = decide(POLICY, 'approve_spend', input);

  it('escalates a LOW spend when the 24-hour total crosses the HIGH row', () => {
    const history = [record(7, 'allowed', spend('Zephyr Print Services', 99000), hoursAgo(1))];
    const result = checkSplitSpend(POLICY, 'approve_spend', input, low, history, NOW);
    expect(result.risk).toBe('HIGH');
    expect(result.approver).toBe('finance-lead');
    expect(result.matchedRule).toContain('records #7');
    expect(result.matchedRule).toContain('₹99,000 already spent with Zephyr Print Services');
    expect(result.matchedRule).toContain('= ₹1,98,000');
    expect(result.matchedRule).toContain('row 1');
  });

  it('leaves the decision alone when the total stays under the limit', () => {
    const history = [record(7, 'allowed', spend('Zephyr Print Services', 1000), hoursAgo(1))];
    expect(checkSplitSpend(POLICY, 'approve_spend', input, low, history, NOW)).toEqual(low);
  });

  it('never touches decisions that are already HIGH, or other actions', () => {
    const history = [record(7, 'allowed', spend('Zephyr Print Services', 99000), hoursAgo(1))];
    const high = decide(POLICY, 'approve_spend', spend('Zephyr Print Services', 240000));
    expect(checkSplitSpend(POLICY, 'approve_spend', input, high, history, NOW)).toEqual(high);
    const read = decide(POLICY, 'grant_system_access', { access_level: 'read' });
    expect(checkSplitSpend(POLICY, 'grant_system_access', { access_level: 'read' }, read, history, NOW)).toEqual(read);
  });
});

describe('governedExecute with spend history', () => {
  function deps(history: () => Promise<LedgerRecord[]>) {
    const ledger: LedgerEntry[] = [];
    const d: GovernedDeps = {
      loadPolicy: async () => POLICY,
      execute: vi.fn(async () => 'spend recorded'),
      createApproval: vi.fn(async () => ({ jiraKey: 'AGENTGATE-9' })),
      appendLedger: async (e) => { ledger.push(e); return { seq: ledger.length }; },
      loadHistory: history,
    };
    return { d, ledger };
  }
  const caller = { platform: 'rovo' as const, agent: 'a', user: 'u' };
  const request = { ...spend('Zephyr Print Services', 99000), reason: 'more printing' };

  it('sends the third ₹99,000 spend for approval instead of running it', async () => {
    const recent = [
      record(1, 'allowed', spend('Zephyr Print Services', 99000), new Date(Date.now() - 3600_000).toISOString()),
    ];
    const { d, ledger } = deps(async () => recent);
    const result = await governedExecute('approve_spend', request, caller, d);
    expect(result).toMatchObject({ status: 'pending_approval', approver: 'finance-lead' });
    expect(d.execute).not.toHaveBeenCalled();
    expect(ledger[0].matched_rule).toContain('split-spend check');
  });

  it('fails safe to HIGH when the history cannot be read', async () => {
    const { d, ledger } = deps(async () => { throw new Error('db down'); });
    const result = await governedExecute('approve_spend', request, caller, d);
    expect(result.status).toBe('pending_approval');
    expect(ledger[0].matched_rule).toContain('spend history unavailable');
  });
});

describe('two spends for the same vendor at the same moment', () => {
  // A small in-memory ledger and lock that behave like the real ones: the history only sees
  // records already written, and a busy lock makes the next caller wait.
  function world(options: { lock: boolean }) {
    const ledger: LedgerRecord[] = [];
    const held = new Set<string>();
    const releases: string[] = [];
    const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
    const d: GovernedDeps = {
      loadPolicy: async () => POLICY,
      execute: vi.fn(async () => { await tick(); return 'spend recorded'; }), // slow, like a real write
      createApproval: vi.fn(async () => ({ jiraKey: 'AGENTGATE-10' })),
      appendLedger: async (e) => {
        ledger.push({ ...record(ledger.length + 1, e.decision, JSON.parse(e.input), new Date().toISOString()), matched_rule: e.matched_rule });
        return { seq: ledger.length };
      },
      loadHistory: async () => { await tick(); return [...ledger]; },
    };
    if (options.lock) {
      d.lockVendor = async (vendor) => {
        const key = vendor.trim().toLowerCase();
        for (let i = 0; i < 100 && held.has(key); i++) await tick();
        if (held.has(key)) return null;
        held.add(key);
        return async () => { held.delete(key); releases.push(key); };
      };
    }
    return { d, ledger, releases };
  }
  const caller = { platform: 'mcp' as const, agent: 'a', user: 'u' };
  const both = (d: GovernedDeps) => Promise.all([
    governedExecute('approve_spend', spend('Zephyr Print Services', 99000), caller, d),
    governedExecute('approve_spend', spend('zephyr print services', 99000), caller, d),
  ]);

  it('without the lock, both slip through (the gap this fixes)', async () => {
    const { d } = world({ lock: false });
    const results = await both(d);
    expect(results.map((r) => r.status)).toEqual(['done', 'done']);
  });

  it('with the lock, the second one waits, sees the first, and goes for approval', async () => {
    const { d, releases } = world({ lock: true });
    const statuses = (await both(d)).map((r) => r.status).sort();
    expect(statuses).toEqual(['done', 'pending_approval']);
    expect(d.execute).toHaveBeenCalledTimes(1);
    expect(releases).toHaveLength(2); // both calls let go of the lock
  });

  it('fails safe to HIGH when the lock stays busy', async () => {
    const { d, ledger } = world({ lock: false });
    d.lockVendor = async () => null;
    const result = await governedExecute('approve_spend', spend('Zephyr Print Services', 500), caller, d);
    expect(result.status).toBe('pending_approval');
    expect(ledger[0].matched_rule).toContain('another spend for this vendor was being checked at the same moment');
  });

  it('fails safe to HIGH when the lock cannot be taken, and releases the lock even if the spend fails', async () => {
    const { d, ledger } = world({ lock: false });
    d.lockVendor = async () => { throw new Error('db down'); };
    await governedExecute('approve_spend', spend('Zephyr Print Services', 500), caller, d);
    expect(ledger[0].matched_rule).toContain('spend lock unavailable (db down)');

    const release = vi.fn(async () => {});
    d.lockVendor = async () => release;
    d.execute = async () => { throw new Error('boom'); };
    const result = await governedExecute('approve_spend', spend('Acme Cloud', 500), caller, d);
    expect(result.status).toBe('failed');
    expect(release).toHaveBeenCalledTimes(1);
  });
});

describe('replayLedger', () => {
  it('reports which past decisions a stricter policy would change', () => {
    const records = [
      record(1, 'allowed', spend('Acme Cloud', 150000), hoursAgo(50)), // LOW under an old 2-lakh limit
      record(2, 'pending_approval', spend('Acme Cloud', 240000), hoursAgo(40)),
      record(3, 'approved', spend('Acme Cloud', 240000), hoursAgo(39)), // follow-up record: skipped
      record(4, 'denied', { access_level: 'write' }, hoursAgo(30), 'grant_system_access'),
      record(5, 'failed', { bad: true }, hoursAgo(20)), // failed call: skipped
    ];
    const result = replayLedger(POLICY, records);
    expect(result.checked).toBe(3);
    expect(result.changed).toHaveLength(1);
    expect(result.changed[0]).toMatchObject({ record: 1, before: 'LOW', after: 'HIGH', summary: '₹1,50,000 for Acme Cloud' });
    expect(result.message).toBe('1 of 3 past decisions would come out differently under the current policy.');
  });

  it('finds split spends that slipped through before the check existed', () => {
    const records = [
      record(1, 'allowed', spend('Zephyr Print Services', 99000), hoursAgo(3)),
      record(2, 'allowed', spend('Zephyr Print Services', 99000), hoursAgo(2)),
      record(3, 'allowed', spend('Zephyr Print Services', 99000), hoursAgo(1)),
    ];
    const result = replayLedger(POLICY, records);
    expect(result.changed.map((c) => c.record)).toEqual([2, 3]);
    expect(result.changed[1].rule).toContain('records #1, #2');
  });

  it('says so when nothing changes', () => {
    const result = replayLedger(POLICY, [record(1, 'allowed', spend('Acme Cloud', 5000), hoursAgo(1))]);
    expect(result.message).toBe('The one past decision comes out the same under the current policy.');
  });
});
