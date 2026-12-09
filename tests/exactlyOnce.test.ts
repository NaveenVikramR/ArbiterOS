import { describe, expect, it, vi } from 'vitest';
import { ACTION_NAMES } from '../src/actions/definitions';
import { ApprovalDeps, handleStatusChange, PendingRequest } from '../src/approvals/flow';
import { requestHash } from '../src/approvals/requestHash';
import { Execution, recoverExecutions, RecoveryDeps, runAndRecord, STUCK_AFTER_MS } from '../src/execution';
import { governedExecute, GovernedDeps, GovernedResult, IdempotencyStore, keyedRequestId, LedgerEntry } from '../src/governed';
import { parsePolicy } from '../src/policy/parser';

const ROWS = [
  ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
  ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
  ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
];
const POLICY = parsePolicy(ROWS, [...ACTION_NAMES]);
const caller = { platform: 'mcp' as const, agent: 'Claude (self-reported)', user: 'user-1' };
const spend = (amount: number) => ({ vendor: 'Acme Cloud', amount_inr: amount, purpose: 'annual plan' });

// --- 3. Approvals bound to the exact request ---

describe('approval: request hash and policy recheck', () => {
  const input = spend(240000);
  const stored = (overrides: Partial<PendingRequest> = {}): PendingRequest => ({
    jiraKey: 'AGENTGATE-11', action: 'approve_spend', input, inputJson: '{}', caller,
    matchedRule: 'row 1', approverRole: 'finance-lead', requestId: 'req-11',
    requestHash: requestHash('approve_spend', input, caller), ...overrides,
  });
  function deps(request: PendingRequest, overrides: Partial<ApprovalDeps> = {}) {
    const ledger: LedgerEntry[] = [];
    const comments: string[] = [];
    const d: ApprovalDeps = {
      claim: async () => request,
      finish: vi.fn(async () => {}),
      execute: vi.fn(async () => 'Spend of ₹2,40,000 approved for Acme Cloud (annual plan)'),
      appendLedger: async (e) => { ledger.push(e); return { seq: ledger.length }; },
      addComment: async (_k, text) => { comments.push(text); },
      latestComment: async () => null,
      displayName: async () => 'Priya',
      ...overrides,
    };
    return { d, ledger, comments };
  }
  const approve = { issueKey: 'AGENTGATE-11', projectKey: 'AGENTGATE', toStatus: 'Approved', actorAccountId: 'acc' };

  it('runs when the stored request still matches its hash', async () => {
    const { d, ledger } = deps(stored());
    const outcome = await handleStatusChange(approve, d);
    expect(outcome).toMatchObject({ decision: 'approved' });
    expect(d.execute).toHaveBeenCalledTimes(1);
    expect(ledger[0].decision).toBe('approved');
  });

  it('refuses to run when the stored request was edited after the item was created', async () => {
    // Someone changed the amount in the database while the item waited in Jira.
    const { d, ledger, comments } = deps(stored({ input: spend(2400000) }));
    const outcome = await handleStatusChange(approve, d);
    expect(outcome).toMatchObject({ decision: 'failed' });
    expect(d.execute).not.toHaveBeenCalled();
    expect(ledger[0]).toMatchObject({ decision: 'failed' });
    expect(ledger[0].outcome).toContain('stored request changed after approval was requested');
    expect(comments[0]).toContain('stored request changed');
    expect(d.finish).toHaveBeenCalledWith('AGENTGATE-11', 'failed', expect.any(String));
  });

  it('does not run when the policy now blocks the action (the stricter decision wins)', async () => {
    const strict = parsePolicy([['approve_spend', 'amount_inr > 200000', 'BLOCK', '-'], ...ROWS], [...ACTION_NAMES]);
    const { d, ledger, comments } = deps(stored(), { loadPolicy: async () => strict });
    const outcome = await handleStatusChange(approve, d);
    expect(outcome).toMatchObject({ decision: 'denied' });
    expect(d.execute).not.toHaveBeenCalled();
    expect(ledger[0]).toMatchObject({ decision: 'denied' });
    expect(ledger[0].matched_rule).toContain('BLOCK');
    expect(comments[0]).toContain('now blocks it');
  });

  it('still runs when the policy now says LOW, or cannot be read: the approval covers HIGH', async () => {
    const lenient = parsePolicy([['approve_spend', 'always', 'LOW', '-']], [...ACTION_NAMES]);
    const first = deps(stored(), { loadPolicy: async () => lenient });
    expect(await handleStatusChange(approve, first.d)).toMatchObject({ decision: 'approved' });
    const second = deps(stored(), { loadPolicy: async () => { throw new Error('page gone'); } });
    expect(await handleStatusChange(approve, second.d)).toMatchObject({ decision: 'approved' });
  });
});

// --- 4. Exactly-once execution ---

// A small world that behaves like the real tables: the executor keys rows by request ID, the outbox
// holds intents, and the ledger is a list. `crashAfterRun` makes the next ledger write throw, like a
// function that dies right after the action ran.
function world() {
  const effects = new Map<string, string>(); // request ID -> the row the action wrote
  const outbox = new Map<string, Execution & { status: string; seq?: number }>();
  const ledger: LedgerEntry[] = [];
  const keyed = new Map<string, GovernedResult | null>();
  let crashAfterRun = false;

  const execute = vi.fn(async (_action: string, input: Record<string, unknown>, requestId: string) => {
    if (!effects.has(requestId)) effects.set(requestId, `spend ${input.amount_inr}`);
    return `Spend recorded`;
  });
  const appendLedger = async (e: LedgerEntry) => {
    if (crashAfterRun) { crashAfterRun = false; throw new Error('function crashed'); }
    ledger.push(e);
    return { seq: ledger.length };
  };
  const idempotency: IdempotencyStore = {
    async begin(id) {
      if (!keyed.has(id)) { keyed.set(id, null); return { state: 'new' }; }
      const result = keyed.get(id);
      return result ? { state: 'done', result } : { state: 'busy' };
    },
    async save(id, result) { keyed.set(id, result); },
  };
  const gate: GovernedDeps = {
    loadPolicy: async () => POLICY,
    createApproval: async () => ({ jiraKey: 'AGENTGATE-12' }),
    execute, appendLedger, idempotency,
    startExecution: async (x) => {
      if (outbox.has(x.requestId)) return false;
      outbox.set(x.requestId, { ...x, status: 'executing', startedAt: 0 });
      return true;
    },
    finishExecution: async (id, seq) => { outbox.set(id, { ...outbox.get(id)!, status: 'done', seq }); },
  };
  const recovery: RecoveryDeps = {
    stuckExecutions: async () => [...outbox.values()].filter((x) => x.status === 'executing'),
    claimForRecovery: async () => true,
    ledgerRecordFor: async (id) => {
      const i = ledger.findIndex((e) => e.decision !== 'pending_approval' && JSON.parse(e.input).request_id === id);
      return i === -1 ? null : i + 1;
    },
    execute, appendLedger,
    finishExecution: gate.finishExecution!,
    saveKeyedResult: async (id, result) => { if (keyed.has(id)) keyed.set(id, result); },
  };
  return { gate, recovery, effects, outbox, ledger, keyed, execute, crash: () => { crashAfterRun = true; } };
}

describe('idempotency_key', () => {
  it('a retry with the same key returns the first result and runs nothing again', async () => {
    const w = world();
    const first = await governedExecute('approve_spend', { ...spend(50000), idempotency_key: 'order-17' }, caller, w.gate);
    const retry = await governedExecute('approve_spend', { ...spend(50000), idempotency_key: 'order-17' }, caller, w.gate);
    expect(first).toMatchObject({ status: 'done', ledgerRecord: 1 });
    expect(retry).toMatchObject({ status: 'done', ledgerRecord: 1, repeated: true });
    expect(w.effects.size).toBe(1);
    expect(w.ledger).toHaveLength(1);
  });

  it('says "in progress" while the first call with that key is still running', async () => {
    const w = world();
    await w.gate.idempotency!.begin(keyedRequestId('user-1', 'approve_spend', 'order-18'));
    const result = await governedExecute('approve_spend', { ...spend(50000), idempotency_key: 'order-18' }, caller, w.gate);
    expect(result.status).toBe('in_progress');
    expect(w.execute).not.toHaveBeenCalled();
    expect(w.ledger).toHaveLength(0);
  });

  it('keys belong to one user and one action', () => {
    const a = keyedRequestId('user-1', 'approve_spend', 'k');
    expect(keyedRequestId('user-2', 'approve_spend', 'k')).not.toBe(a);
    expect(keyedRequestId('user-1', 'create_vendor', 'k')).not.toBe(a);
    expect(keyedRequestId('user-1', 'approve_spend', 'k')).toBe(a);
  });

  it('does nothing if the key store cannot be read', async () => {
    const w = world();
    w.gate.idempotency = { begin: async () => { throw new Error('db down'); }, save: async () => {} };
    const result = await governedExecute('approve_spend', { ...spend(50000), idempotency_key: 'x' }, caller, w.gate);
    expect(result).toMatchObject({ status: 'failed' });
    expect(w.execute).not.toHaveBeenCalled();
    expect(w.ledger[0].outcome).toContain('could not check the idempotency_key');
  });
});

describe('outbox: runAndRecord', () => {
  const execution: Execution = {
    requestId: 'r1', action: 'approve_spend', input: spend(5000),
    entry: { platform: 'mcp', agent: 'a', user: 'u', action: 'approve_spend', input: '{"request_id":"r1"}', matched_rule: 'row 2', approver: '-', jira_key: '-' },
    successDecision: 'allowed', failureDecision: 'failed',
  };

  it('writes the intent before running and marks it done after the ledger record', async () => {
    const order: string[] = [];
    const result = await runAndRecord({
      startExecution: async () => { order.push('intent'); return true; },
      execute: async () => { order.push('run'); return 'ok'; },
      appendLedger: async () => { order.push('ledger'); return { seq: 9 }; },
      finishExecution: async (_id, seq) => { order.push(`done #${seq}`); },
    }, execution);
    expect(order).toEqual(['intent', 'run', 'ledger', 'done #9']);
    expect(result).toEqual({ ok: true, outcome: 'ok', seq: 9 });
  });

  it('does not run when the intent cannot be written, or the request already ran', async () => {
    for (const startExecution of [async () => false, async () => { throw new Error('db down'); }]) {
      const execute = vi.fn(async () => 'ok');
      const result = await runAndRecord({ startExecution, execute, appendLedger: async () => ({ seq: 1 }) }, execution);
      expect(execute).not.toHaveBeenCalled();
      expect(result.ok).toBe(false);
      expect(result.outcome).toContain('not executed');
    }
  });
});

describe('recovery after a crash', () => {
  it('a crash after the action ran ends with exactly one action and one ledger record', async () => {
    const w = world();
    w.crash(); // the function dies after the spend is written, before the ledger record
    await expect(governedExecute('approve_spend', { ...spend(50000), idempotency_key: 'order-19' }, caller, w.gate)).rejects.toThrow('function crashed');
    expect(w.effects.size).toBe(1);
    expect(w.ledger).toHaveLength(0); // the record is missing...

    const log = await recoverExecutions(w.recovery, new Date(Date.now() + STUCK_AFTER_MS));
    expect(log[0]).toContain('recovered, ledger record #1');
    expect(w.effects.size).toBe(1); // ...the re-run added nothing, because the row is keyed by request ID...
    expect(w.ledger).toHaveLength(1); // ...and the record is back
    expect(w.ledger[0]).toMatchObject({ decision: 'allowed' });
    expect(w.ledger[0].outcome).toContain('recorded by the recovery job');
    expect([...w.outbox.values()][0].status).toBe('done');

    // The agent retrying with the same key now gets that result.
    const retry = await governedExecute('approve_spend', { ...spend(50000), idempotency_key: 'order-19' }, caller, w.gate);
    expect(retry).toMatchObject({ status: 'done', ledgerRecord: 1, repeated: true });
  });

  it('a crash after the ledger write only needs the "done" mark', async () => {
    const w = world();
    w.gate.finishExecution = async () => { throw new Error('function crashed'); };
    await governedExecute('approve_spend', spend(50000), caller, w.gate); // finish failure is logged, not thrown
    const log = await recoverExecutions(w.recovery, new Date());
    expect(log[0]).toContain('already recorded as #1, marked done');
    expect(w.execute).toHaveBeenCalledTimes(1);
    expect(w.ledger).toHaveLength(1);
  });

  it('skips an execution another recovery run has claimed', async () => {
    const w = world();
    w.crash();
    await governedExecute('approve_spend', spend(50000), caller, w.gate).catch(() => {});
    w.recovery.claimForRecovery = async () => false;
    expect(await recoverExecutions(w.recovery, new Date())).toEqual([]);
    expect(w.ledger).toHaveLength(0);
  });
});
