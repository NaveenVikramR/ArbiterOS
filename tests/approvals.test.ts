import { describe, expect, it, vi } from 'vitest';
import { ApprovalDeps, handleStatusChange, PendingRequest, statusChangeFromEvent, StatusChange } from '../src/approvals/flow';
import { LedgerEntry } from '../src/governed';

const STORED: PendingRequest = {
  jiraKey: 'AGENTGATE-7',
  action: 'approve_spend',
  input: { vendor: 'Acme Cloud', amount_inr: 240000, purpose: 'annual plan' },
  inputJson: '{"amount_inr":240000,"purpose":"annual plan","reason":"team growth","vendor":"Acme Cloud"}',
  caller: { platform: 'mcp', agent: 'Claude (self-reported)', user: 'user-1' },
  matchedRule: 'row 1: approve_spend | amount_inr > 100000 | HIGH | finance-lead',
  approverRole: 'finance-lead',
  requestId: 'req-7',
  requestHash: null, // a request stored before hashes existed; the hash tests set one
};

// A fake pending store that behaves like the real conditional UPDATE: only the first claim wins.
function fakeDeps(overrides: Partial<ApprovalDeps> = {}) {
  const statuses = new Map<string, string>([['AGENTGATE-7', 'pending']]);
  const ledger: LedgerEntry[] = [];
  const comments: string[] = [];
  const deps: ApprovalDeps = {
    claim: vi.fn(async (key: string) => {
      if (statuses.get(key) !== 'pending') return null;
      statuses.set(key, 'processing');
      return STORED;
    }),
    finish: vi.fn(async (key: string, status: string) => { statuses.set(key, status); }),
    execute: vi.fn(async () => 'Spend of ₹2,40,000 approved for Acme Cloud (annual plan)'),
    appendLedger: vi.fn(async (e: LedgerEntry) => { ledger.push(e); return { seq: 10 + ledger.length }; }),
    addComment: vi.fn(async (_key: string, text: string) => { comments.push(text); }),
    latestComment: vi.fn(async () => 'Budget frozen until Q1'),
    displayName: vi.fn(async () => 'Priya (Finance)'),
    ...overrides,
  };
  return { deps, ledger, comments, statuses };
}

const change = (toStatus: string, overrides: Partial<StatusChange> = {}): StatusChange => ({
  issueKey: 'AGENTGATE-7', projectKey: 'AGENTGATE', toStatus, actorAccountId: 'acc-priya', ...overrides,
});

describe('handleStatusChange', () => {
  it('Approved: runs the stored action, logs it as approved, comments the result', async () => {
    const { deps, ledger, comments, statuses } = fakeDeps();
    const outcome = await handleStatusChange(change('Approved'), deps);

    expect(outcome).toEqual({ handled: true, decision: 'approved', ledgerRecord: 11 });
    expect(deps.execute).toHaveBeenCalledWith('approve_spend', STORED.input, 'req-7');
    expect(ledger[0]).toMatchObject({
      decision: 'approved', approver: 'Priya (Finance) (finance-lead)', jira_key: 'AGENTGATE-7',
      input: STORED.inputJson, platform: 'mcp', agent: 'Claude (self-reported)',
    });
    expect(comments[0]).toContain('approved by Priya (Finance) and executed');
    expect(statuses.get('AGENTGATE-7')).toBe('done');
  });

  it('runs at most once even if the trigger fires twice', async () => {
    const { deps, ledger } = fakeDeps();
    await handleStatusChange(change('Approved'), deps);
    const second = await handleStatusChange(change('Approved'), deps);

    expect(second.handled).toBe(false);
    expect(deps.execute).toHaveBeenCalledTimes(1);
    expect(ledger).toHaveLength(1);
  });

  it('runs at most once even when two deliveries arrive at the same moment', async () => {
    const { deps } = fakeDeps();
    await Promise.all([handleStatusChange(change('Approved'), deps), handleStatusChange(change('Approved'), deps)]);
    expect(deps.execute).toHaveBeenCalledTimes(1);
  });

  it('cannot be approved after it was rejected', async () => {
    const { deps } = fakeDeps();
    await handleStatusChange(change('Rejected'), deps);
    const later = await handleStatusChange(change('Approved'), deps);
    expect(later.handled).toBe(false);
    expect(deps.execute).not.toHaveBeenCalled();
  });

  it('Rejected: does not run, logs the approver comment as the reason', async () => {
    const { deps, ledger, comments, statuses } = fakeDeps();
    const outcome = await handleStatusChange(change('Rejected'), deps);

    expect(outcome).toMatchObject({ handled: true, decision: 'rejected' });
    expect(deps.execute).not.toHaveBeenCalled();
    expect(deps.latestComment).toHaveBeenCalledWith('AGENTGATE-7', 'acc-priya');
    expect(ledger[0]).toMatchObject({ decision: 'rejected', outcome: 'rejected, not executed. Reason: Budget frozen until Q1' });
    expect(comments[0]).toContain('not executed');
    expect(comments[0]).toContain('Reason: Budget frozen until Q1');
    expect(statuses.get('AGENTGATE-7')).toBe('rejected');
  });

  it('Rejected without a comment still logs a clear reason', async () => {
    const { deps, ledger } = fakeDeps({ latestComment: vi.fn(async () => null) });
    await handleStatusChange(change('Rejected'), deps);
    expect(ledger[0].outcome).toBe('rejected, not executed. Reason: no comment given');
  });

  it('Rejected comment ending in a full stop does not produce ".."', async () => {
    const { deps, ledger, comments } = fakeDeps({ latestComment: vi.fn(async () => 'On hold until review is done.') });
    await handleStatusChange(change('Rejected'), deps);
    expect(ledger[0].outcome).toBe('rejected, not executed. Reason: On hold until review is done.');
    expect(comments[0]).toContain('Reason: On hold until review is done. Ledger record #');
    expect(comments[0]).not.toContain('..');
  });

  it('Approved but execution fails: logged honestly as approved + failed outcome', async () => {
    const { deps, ledger, comments, statuses } = fakeDeps({ execute: vi.fn(async () => { throw new Error('vendor missing'); }) });
    await handleStatusChange(change('Approved'), deps);
    expect(ledger[0]).toMatchObject({ decision: 'approved', outcome: 'execution failed: vendor missing' });
    expect(comments[0]).toContain('execution failed');
    expect(statuses.get('AGENTGATE-7')).toBe('failed');
  });

  it('ignores other projects, other statuses, and items the app did not create', async () => {
    const { deps } = fakeDeps();
    expect((await handleStatusChange(change('Approved', { projectKey: 'PROC', issueKey: 'PROC-1' }), deps)).handled).toBe(false);
    expect((await handleStatusChange(change('In Progress'), deps)).handled).toBe(false);
    expect((await handleStatusChange(change('Approved', { issueKey: 'AGENTGATE-99' }), deps)).handled).toBe(false);
    expect((await handleStatusChange(null, deps)).handled).toBe(false);
    expect(deps.execute).not.toHaveBeenCalled();
  });
});

describe('statusChangeFromEvent', () => {
  it('reads the status change from a Jira updated-issue event', () => {
    const event: any = {
      issue: { key: 'AGENTGATE-7', fields: { project: { key: 'AGENTGATE' } } },
      atlassianId: 'acc-priya',
      changelog: { items: [{ field: 'summary' }, { field: 'status', fromString: 'To Do', toString: 'Approved' }] },
    };
    expect(statusChangeFromEvent(event)).toEqual({
      issueKey: 'AGENTGATE-7', projectKey: 'AGENTGATE', toStatus: 'Approved', actorAccountId: 'acc-priya',
    });
  });

  it('returns null when the status did not change (e.g. someone edited the description)', () => {
    expect(statusChangeFromEvent({ issue: { key: 'AGENTGATE-7' }, changelog: { items: [{ field: 'description' }] } })).toBeNull();
  });

  it('never reads the input from the ticket: only issue key, project, status and actor are used', () => {
    const event = {
      issue: { key: 'AGENTGATE-7', fields: { project: { key: 'AGENTGATE' }, description: 'amount_inr: 9999999' } },
      atlassianId: 'acc-x',
      changelog: { items: [{ field: 'status', toString: 'Approved' }] },
    };
    expect(Object.keys(statusChangeFromEvent(event)!)).toEqual(['issueKey', 'projectKey', 'toStatus', 'actorAccountId']);
  });
});
