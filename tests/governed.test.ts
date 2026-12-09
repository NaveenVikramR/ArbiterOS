import { describe, expect, it, vi } from 'vitest';
import { governedExecute, GovernedDeps, LedgerEntry, Caller } from '../src/governed';
import { parsePolicy } from '../src/policy/parser';
import { ACTION_NAMES } from '../src/actions/definitions';
import { callerFromForge } from '../src/caller';

const POLICY = parsePolicy(
  [
    ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
    ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
    ['grant_system_access', 'system = payroll', 'BLOCK', '-'],
    ['grant_system_access', 'access_level = read', 'LOW', '-'],
    ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
  ],
  [...ACTION_NAMES]
);

const CALLER: Caller = { platform: 'mcp', agent: 'Claude (self-reported)', user: 'user-1' };

// Fake versions of everything that would talk to Forge. Each test can override one.
function fakeDeps(overrides: Partial<GovernedDeps> = {}) {
  const ledger: LedgerEntry[] = [];
  const deps: GovernedDeps = {
    loadPolicy: vi.fn(async () => POLICY),
    execute: vi.fn(async () => 'spend recorded'),
    createApproval: vi.fn(async () => ({ jiraKey: 'AGENTGATE-7' })),
    appendLedger: vi.fn(async (e: LedgerEntry) => {
      ledger.push(e);
      return { seq: ledger.length };
    }),
    ...overrides,
  };
  return { deps, ledger };
}

const SMALL_SPEND = { vendor: 'Acme Cloud', amount_inr: 50000, purpose: 'licences', reason: 'renewal' };
const BIG_SPEND = { vendor: 'Acme Cloud', amount_inr: 240000, purpose: 'annual plan', reason: 'team growth' };

describe('governedExecute', () => {
  it('LOW: runs the action and records it as allowed', async () => {
    const { deps, ledger } = fakeDeps();
    const result = await governedExecute('approve_spend', SMALL_SPEND, CALLER, deps);

    expect(result).toMatchObject({ status: 'done', summary: 'spend recorded', ledgerRecord: 1 });
    expect(deps.execute).toHaveBeenCalledWith('approve_spend', { vendor: 'Acme Cloud', amount_inr: 50000, purpose: 'licences' }, expect.any(String));
    expect(deps.createApproval).not.toHaveBeenCalled();
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ decision: 'allowed', platform: 'mcp', agent: 'Claude (self-reported)', user: 'user-1' });
    expect(ledger[0].matched_rule).toContain('row 2');
    expect(JSON.parse(ledger[0].input)).toMatchObject({ amount_inr: 50000, reason: 'renewal' });
    // The same request ID goes to the executor and into the ledger record, so the two can be matched.
    expect(JSON.parse(ledger[0].input).request_id).toBe(vi.mocked(deps.execute).mock.calls[0][2]);
  });

  it('HIGH: does NOT run the action, opens an approval and reports pending', async () => {
    const { deps, ledger } = fakeDeps();
    const result = await governedExecute('approve_spend', BIG_SPEND, CALLER, deps);

    expect(result).toMatchObject({ status: 'pending_approval', jiraKey: 'AGENTGATE-7', approver: 'finance-lead' });
    expect(deps.execute).not.toHaveBeenCalled();
    expect(deps.createApproval).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'approve_spend', reason: 'team growth', caller: CALLER })
    );
    expect(ledger[0]).toMatchObject({ decision: 'pending_approval', jira_key: 'AGENTGATE-7', approver: 'finance-lead' });
  });

  it('BLOCK: denies without running or asking anyone', async () => {
    const { deps, ledger } = fakeDeps();
    const result = await governedExecute(
      'grant_system_access', { vendor: 'Acme Cloud', system: 'Payroll', access_level: 'read' }, CALLER, deps
    );

    expect(result.status).toBe('denied');
    expect(deps.execute).not.toHaveBeenCalled();
    expect(deps.createApproval).not.toHaveBeenCalled();
    expect(ledger[0]).toMatchObject({ decision: 'denied', outcome: 'blocked by policy' });
  });

  it('no matching rule: falls back to the catch-all and needs approval', async () => {
    const { deps } = fakeDeps();
    const result = await governedExecute(
      'grant_system_access', { vendor: 'Acme Cloud', system: 'CRM', access_level: 'write' }, CALLER, deps
    );
    expect(result).toMatchObject({ status: 'pending_approval', approver: 'ops-lead' });
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('policy page unreadable: fails safe to approval, never runs', async () => {
    const { deps, ledger } = fakeDeps({ loadPolicy: vi.fn(async () => { throw new Error('page not found'); }) });
    const result = await governedExecute('approve_spend', SMALL_SPEND, CALLER, deps);

    expect(result).toMatchObject({ status: 'pending_approval', approver: 'ops-lead' });
    expect(deps.execute).not.toHaveBeenCalled();
    expect(ledger[0].matched_rule).toContain('policy unavailable (page not found)');
  });

  it('invalid input: recorded as failed, policy never consulted', async () => {
    const { deps, ledger } = fakeDeps();
    const result = await governedExecute('approve_spend', { vendor: 'Acme Cloud', amount_inr: 'lots', purpose: 'x' }, CALLER, deps);

    expect(result).toMatchObject({ status: 'failed', error: 'invalid input: "amount_inr" must be a number' });
    expect(deps.loadPolicy).not.toHaveBeenCalled();
    expect(deps.execute).not.toHaveBeenCalled();
    expect(ledger[0].decision).toBe('failed');
  });

  it('execution error: recorded as failed and reported honestly', async () => {
    const { deps, ledger } = fakeDeps({ execute: vi.fn(async () => { throw new Error('database busy'); }) });
    const result = await governedExecute('approve_spend', SMALL_SPEND, CALLER, deps);

    expect(result).toMatchObject({ status: 'failed', error: 'execution failed: database busy' });
    expect(ledger[0]).toMatchObject({ decision: 'failed', outcome: 'execution failed: database busy' });
  });

  it('approval could not be created: recorded as failed, action not run', async () => {
    const { deps, ledger } = fakeDeps({ createApproval: vi.fn(async () => { throw new Error('Jira down'); }) });
    const result = await governedExecute('approve_spend', BIG_SPEND, CALLER, deps);

    expect(result.status).toBe('failed');
    expect(deps.execute).not.toHaveBeenCalled();
    expect(ledger[0].outcome).toBe('could not create approval: Jira down');
  });

  it('writes exactly one ledger record per call', async () => {
    const { deps, ledger } = fakeDeps();
    await governedExecute('approve_spend', SMALL_SPEND, CALLER, deps);
    await governedExecute('approve_spend', BIG_SPEND, CALLER, deps);
    expect(ledger).toHaveLength(2);
  });
});

describe('callerFromForge', () => {
  it('detects Rovo from agentId (shape taken from real day-1 logs)', () => {
    const payload = { message: 'hello', context: { agentId: 'a1b2c3d4', accountId: 'acc-1', cloudId: 'c' } };
    expect(callerFromForge(payload, { principal: { accountId: 'acc-1' } })).toEqual({
      platform: 'rovo', agent: 'Rovo agent a1b2c3d4', user: 'acc-1',
    });
  });

  it('treats a call without agentId as MCP and marks the agent name as self-reported', () => {
    const payload = { agent_name: 'Claude', context: { cloudId: 'c' } };
    expect(callerFromForge(payload, { principal: { accountId: 'acc-1' } })).toEqual({
      platform: 'mcp', agent: 'Claude (self-reported)', user: 'acc-1',
    });
    expect(callerFromForge({}, {}).agent).toBe('unnamed MCP client');
  });
});
