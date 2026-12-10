import { describe, expect, it, vi } from 'vitest';
import { ACTION_NAMES } from '../src/actions/definitions';
import { ApprovalDeps, handleStatusChange, PendingRequest } from '../src/approvals/flow';
import { requestHash } from '../src/approvals/requestHash';
import { governedExecute, GovernedDeps, LedgerEntry } from '../src/governed';
import { buildRecord, LedgerRecord } from '../src/ledger/hash';
import { checkBehaviour, nearLimit, Quarantine, spendLimit } from '../src/policy/behaviour';
import { decide } from '../src/policy/matcher';
import { parsePolicy } from '../src/policy/parser';

const ROWS = [
  ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
  ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
  ['grant_system_access', 'access_level = write', 'BLOCK', '-'],
  ['publish_vendor_page', 'always', 'LOW', '-'],
  ['create_vendor', 'always', 'LOW', '-'],
  ['*', '(no other rule matched)', 'HIGH', 'ops-lead'],
];
const POLICY = parsePolicy(ROWS, [...ACTION_NAMES]);
const caller = { platform: 'mcp' as const, agent: 'Claude (self-reported)', user: 'acc-asha' };
const NOW = new Date('2026-12-10T10:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000).toISOString();

function records(...rows: Array<{ action: string; input: object; decision: LedgerEntry['decision']; minutesAgo: number; user?: string }>) {
  const out: LedgerRecord[] = [];
  for (const r of rows) {
    out.push(buildRecord({
      timestamp: ago(r.minutesAgo), platform: 'mcp', agent: 'x', user: r.user ?? caller.user, action: r.action,
      input: JSON.stringify(r.input), matched_rule: '-', decision: r.decision, approver: '-', outcome: '-', jira_key: '-',
    }, out[out.length - 1]));
  }
  return out;
}

function check(action: string, input: Record<string, unknown>, history: LedgerRecord[], quarantine: Quarantine | null = null) {
  return checkBehaviour({ policy: POLICY, action, input, caller, decision: decide(POLICY, action, input), history, quarantine, now: NOW });
}

describe('near the limit', () => {
  it('finds the spend limit in the table and the 5% band under it', () => {
    const limit = spendLimit(POLICY)!;
    expect(limit).toEqual({ limit: 100000, inclusive: false, approver: 'finance-lead' });
    expect([95000, 99999, 100000].map((a) => nearLimit(a, limit))).toEqual([true, true, true]);
    expect([94999, 100001].map((a) => nearLimit(a, limit))).toEqual([false, false]);
  });

  it('a second near-limit spend in 24 hours, to any vendor, needs the finance lead', () => {
    const history = records({ action: 'approve_spend', input: { vendor: 'Nimbus Analytics', amount_inr: 98000 }, decision: 'allowed', minutesAgo: 300 });
    const { decision } = check('approve_spend', { vendor: 'Acme Cloud', amount_inr: 97000 }, history);
    expect(decision).toMatchObject({ risk: 'HIGH', approver: 'finance-lead' });
    expect(decision.matchedRule).toContain('near-limit check: ₹97,000 is within 5% under the ₹1,00,000 limit');
    expect(decision.matchedRule).toContain('(records #1)');
    // Another account's spends don't count, and neither does a single near-limit spend.
    const theirs = records({ action: 'approve_spend', input: { vendor: 'Nimbus Analytics', amount_inr: 98000 }, decision: 'allowed', minutesAgo: 5, user: 'acc-ravi' });
    expect(check('approve_spend', { vendor: 'Acme Cloud', amount_inr: 97000 }, theirs).decision.risk).toBe('LOW');
  });
});

describe('new vendor plus immediate spend', () => {
  it('paying a vendor this account created within the hour needs approval; after an hour it does not', () => {
    const fresh = records({ action: 'create_vendor', input: { name: 'Orbit Data' }, decision: 'allowed', minutesAgo: 3 });
    const { decision } = check('approve_spend', { vendor: 'orbit data', amount_inr: 20000 }, fresh);
    expect(decision.risk).toBe('HIGH');
    expect(decision.matchedRule).toContain('new-vendor check: this account created orbit data 3 minute(s) ago (record #1)');
    const old = records({ action: 'create_vendor', input: { name: 'Orbit Data' }, decision: 'allowed', minutesAgo: 61 });
    expect(check('approve_spend', { vendor: 'Orbit Data', amount_inr: 20000 }, old).decision.risk).toBe('LOW');
  });
});

describe('too fast', () => {
  it('the 11th call within a minute needs approval', () => {
    const ten = records(...Array.from({ length: 10 }, () => ({ action: 'publish_vendor_page', input: { vendor: 'Acme Cloud' }, decision: 'allowed' as const, minutesAgo: 0.5 })));
    const { decision } = check('publish_vendor_page', { vendor: 'Acme Cloud' }, ten);
    expect(decision).toMatchObject({ risk: 'HIGH', approver: 'ops-lead' });
    expect(decision.matchedRule).toContain('rate check: 10 calls from this account on mcp in the last minute (limit 10 a minute)');
    expect(check('publish_vendor_page', { vendor: 'Acme Cloud' }, ten.slice(1)).decision.risk).toBe('LOW');
  });
});

describe('quarantine', () => {
  const denials = records(
    ...[1, 2, 3].map((m) => ({ action: 'grant_system_access', input: { access_level: 'write' }, decision: 'denied' as const, minutesAgo: m }))
  );

  it('three denials within ten minutes start a quarantine, and this call is HIGH', () => {
    const result = check('publish_vendor_page', { vendor: 'Acme Cloud' }, denials);
    expect(result.decision.risk).toBe('HIGH');
    expect(result.startQuarantine).toMatchObject({ identity: 'mcp:acc-asha', reason: expect.stringContaining('3 denied or rejected calls within 10 minutes (records #1, #2, #3)') });
    // Spread over more than ten minutes, they don't.
    const spread = records(...[1, 8, 15].map((m) => ({ action: 'grant_system_access', input: {}, decision: 'denied' as const, minutesAgo: m })));
    expect(check('publish_vendor_page', { vendor: 'Acme Cloud' }, spread).startQuarantine).toBeNull();
  });

  const inForce: Quarantine = { identity: 'mcp:acc-asha', agent: 'Claude', reason: '3 denied calls', startedAt: ago(5), releasedAt: null };

  it('a quarantine in force makes every call HIGH, keeps BLOCK, and notes it on HIGH calls', () => {
    expect(check('publish_vendor_page', { vendor: 'Acme Cloud' }, [], inForce).decision.matchedRule).toContain('quarantine: this account on mcp has been quarantined');
    expect(check('grant_system_access', { access_level: 'write' }, [], inForce).decision.risk).toBe('BLOCK');
    const high = check('approve_spend', { vendor: 'Acme Cloud', amount_inr: 500000 }, [], inForce).decision;
    expect(high).toMatchObject({ risk: 'HIGH', approver: 'finance-lead' });
    expect(high.matchedRule).toMatch(/^row 1: .* · quarantine:/);
  });

  it('after a release, denials from before it do not count again', () => {
    const released = { ...inForce, releasedAt: ago(0.5) };
    const result = check('publish_vendor_page', { vendor: 'Acme Cloud' }, denials, released);
    expect(result).toMatchObject({ decision: { risk: 'LOW' }, startQuarantine: null });
  });
});

describe('the gate with behaviour checks', () => {
  function deps(overrides: Partial<GovernedDeps> = {}) {
    const ledger: LedgerEntry[] = [];
    const started: unknown[] = [];
    const d: GovernedDeps = {
      loadPolicy: async () => POLICY,
      execute: vi.fn(async () => 'done'),
      createApproval: async () => ({ jiraKey: 'AGENTGATE-30' }),
      appendLedger: async (e) => { ledger.push(e); return { seq: ledger.length }; },
      loadHistory: async () => records(...[0.2, 0.3, 0.4].map((m) => ({ action: 'grant_system_access', input: {}, decision: 'denied' as const, minutesAgo: m })))
        .map((r) => ({ ...r, timestamp: new Date(Date.now() - 20_000).toISOString() })),
      quarantine: { latest: async () => null, start: async (e) => { started.push(e); } },
      ...overrides,
    };
    return { d, ledger, started };
  }

  it('saves the quarantine and sends the call for approval', async () => {
    const { d, ledger, started } = deps();
    const result = await governedExecute('publish_vendor_page', { vendor: 'Acme Cloud' }, caller, d);
    expect(result.status).toBe('pending_approval');
    expect(d.execute).not.toHaveBeenCalled();
    expect(started).toHaveLength(1);
    expect(ledger[0].matched_rule).toContain('quarantine started');
  });

  it('fails safe when the history or the quarantine list cannot be read', async () => {
    const noHistory = deps({ loadHistory: async () => { throw new Error('db down'); } });
    expect((await governedExecute('publish_vendor_page', { vendor: 'Acme Cloud' }, caller, noHistory.d)).status).toBe('pending_approval');
    expect(noHistory.ledger[0].matched_rule).toContain('ledger history unavailable for the behaviour checks (db down)');
    const noList = deps({ loadHistory: async () => [], quarantine: { latest: async () => { throw new Error('db down'); }, start: async () => {} } });
    expect((await governedExecute('publish_vendor_page', { vendor: 'Acme Cloud' }, caller, noList.d)).status).toBe('pending_approval');
    expect(noList.ledger[0].matched_rule).toContain('quarantine list unavailable');
  });
});

describe('self-approval', () => {
  const input = { vendor: 'Acme Cloud', amount_inr: 200000, purpose: 'plan' };
  const request: PendingRequest = {
    jiraKey: 'AGENTGATE-31', action: 'approve_spend', input, inputJson: '{}', caller, matchedRule: 'row 1',
    approverRole: 'finance-lead', requestId: 'r-31', requestHash: requestHash('approve_spend', input, caller),
  };
  function deps(allowSelfApproval?: boolean) {
    const ledger: LedgerEntry[] = [];
    const d: ApprovalDeps = {
      claim: async () => request, finish: vi.fn(async () => {}), unclaim: vi.fn(async () => {}),
      execute: vi.fn(async () => 'spent'),
      appendLedger: async (e) => { ledger.push(e); return { seq: ledger.length }; },
      addComment: async () => {}, latestComment: async () => null, displayName: async () => 'Asha', allowSelfApproval,
    };
    return { d, ledger };
  }
  const approve = (actor: string) => ({ issueKey: 'AGENTGATE-31', projectKey: 'AGENTGATE', toStatus: 'Approved', actorAccountId: actor });

  it('is refused by default and the request goes back to waiting', async () => {
    const { d, ledger } = deps();
    expect(await handleStatusChange(approve('acc-asha'), d)).toMatchObject({ handled: true, decision: 'denied' });
    expect(d.execute).not.toHaveBeenCalled();
    expect(d.unclaim).toHaveBeenCalledWith('AGENTGATE-31');
    expect(ledger[0].outcome).toContain('self-approval');
  });

  it('runs when the install allows it, and the ledger says it was a self-approval', async () => {
    const { d, ledger } = deps(true);
    expect(await handleStatusChange(approve('acc-asha'), d)).toMatchObject({ decision: 'approved' });
    expect(ledger[0].approver).toBe('Asha (finance-lead), self-approval allowed on this install');
  });

  it('rejecting your own agent request is always allowed', async () => {
    const { d } = deps();
    expect(await handleStatusChange({ ...approve('acc-asha'), toStatus: 'Rejected' }, d)).toMatchObject({ decision: 'rejected' });
  });
});

describe('insertOnce (Forge SQL duplicates)', async () => {
  const { insertOnce } = await import('../src/db/insertOnce');
  it('tells an insert, a taken key and a real error apart without reading the error text', async () => {
    const generic = new Error('Unknown SQL execution error');
    expect(await insertOnce(async () => {}, async () => true)).toBe('inserted');
    expect(await insertOnce(async () => { throw generic; }, async () => true)).toBe('exists');
    await expect(insertOnce(async () => { throw generic; }, async () => false)).rejects.toThrow('Unknown SQL execution error');
  });
});
