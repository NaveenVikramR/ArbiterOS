// governedExecute: the one gate every agent action goes through.
//
//   same idempotency_key as before? -> return the first result, run nothing
//   validate input -> policy decision (+ split-spend check) -> LOW: run it | HIGH: ask for approval | BLOCK: deny
//   -> write exactly one ledger record -> tell the agent what really happened
//
// Every call gets a request ID. It goes into the ledger record's input, the stored approval request and
// the rows the action writes, so a LOW action or an approved one runs at most once (see execution.ts).
//
// Everything that talks to Forge (policy page, database, Jira) is passed in as `deps`,
// so this file is plain logic and the tests can call it directly.

import { createHash, randomUUID } from 'crypto';
import { ActionInput, ActionName, validateInput } from './actions/definitions';
import { ExecutionDeps, runAndRecord } from './execution';
import { decide, Decision, FAILSAFE_APPROVER } from './policy/matcher';
import { Policy } from './policy/parser';
import { canonicalJson, LedgerRecord } from './ledger/hash';
import { checkSplitSpend } from './policy/splitSpend';
import { checkBehaviour, identityOf, Quarantine } from './policy/behaviour';
import { shadowNote } from './policy/lifecycle';

export interface Caller {
  platform: 'rovo' | 'mcp';
  agent: string; // for MCP this is self-reported by the agent, never verified
  user: string; // Atlassian account ID of the person the agent acts for
}

export interface LedgerEntry {
  platform: string;
  agent: string;
  user: string;
  action: string;
  input: string;
  matched_rule: string;
  // approved / rejected are written later, by the Jira trigger, when a human decides.
  decision: 'allowed' | 'pending_approval' | 'approved' | 'rejected' | 'denied' | 'failed';
  approver: string;
  outcome: string;
  jira_key: string;
  policy_version?: number; // which published policy version decided this (see policy/lifecycle.ts)
  policy_hash?: string;
}

export interface ApprovalRequest {
  action: ActionName;
  input: ActionInput;
  inputJson: string; // same text as the ledger's input field, so later records match exactly
  requestId: string;
  caller: Caller;
  decision: Decision;
  reason: string;
}

// Remembers the result of each call made with an idempotency_key, so a retry gets the same answer.
export interface IdempotencyStore {
  begin(requestId: string): Promise<{ state: 'new' } | { state: 'busy' } | { state: 'done'; result: GovernedResult }>;
  save(requestId: string, result: GovernedResult): Promise<void>;
}

// execute(), appendLedger() and the optional outbox (startExecution / finishExecution) come from ExecutionDeps.
export interface GovernedDeps extends ExecutionDeps {
  loadPolicy(): Promise<Policy>; // throws if the policy page cannot be read
  createApproval(request: ApprovalRequest): Promise<{ jiraKey: string }>;
  // Recent ledger records (at least the last 24 hours), for the split-spend and behaviour checks.
  // Optional: without it those checks are skipped.
  loadHistory?(): Promise<LedgerRecord[]>;
  // Quarantined agents (see policy/behaviour.ts). Optional: without it there is no quarantine.
  quarantine?: {
    latest(identity: string): Promise<Quarantine | null>;
    start(entry: Omit<Quarantine, 'releasedAt'>): Promise<void>;
  };
  // Short lock per vendor, so two spends for the same vendor are checked one after the other.
  // Returns a function that releases the lock, or null if another spend kept it busy too long.
  lockVendor?(vendor: string): Promise<(() => Promise<void>) | null>;
  idempotency?: IdempotencyStore;
  // Shadow mode: a draft evaluated next to the live policy. Returns null when shadow mode is off.
  loadShadow?(): Promise<{ policy: Policy; hash: string } | null>;
}

export type GovernedResult =
  | { status: 'done'; summary: string; ledgerRecord: number; matchedRule: string }
  | { status: 'pending_approval'; jiraKey: string; approver: string; ledgerRecord: number; matchedRule: string }
  | { status: 'denied'; ledgerRecord: number; matchedRule: string }
  | { status: 'failed'; error: string; ledgerRecord: number }
  // A call with the same idempotency_key is still running (or was interrupted and is being recovered).
  | { status: 'in_progress'; requestId: string };

/** The request ID for a call with an idempotency_key: the same user, action and key always give the same ID. */
export function keyedRequestId(user: string, action: string, key: string): string {
  return `k-${createHash('sha256').update(`${user}
${action}
${key}`).digest('hex').slice(0, 40)}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function governedExecute(
  action: ActionName,
  rawInput: ActionInput,
  caller: Caller,
  deps: GovernedDeps
): Promise<GovernedResult & { repeated?: boolean }> {
  const key = String(rawInput.idempotency_key ?? '').trim();
  const requestId = key ? keyedRequestId(caller.user, action, key) : randomUUID();
  if (!key || !deps.idempotency) return decideAndAct(action, rawInput, caller, deps, requestId);

  // 0. A retry with the same key gets the first result back; nothing runs again and nothing new is logged.
  let seen: Awaited<ReturnType<IdempotencyStore['begin']>>;
  try {
    seen = await deps.idempotency.begin(requestId);
  } catch (error) {
    console.log('idempotency check failed', errorText(error));
    const outcome = `could not check the idempotency_key (${errorText(error)}), so nothing was done`;
    const { seq } = await deps.appendLedger({
      platform: caller.platform, agent: caller.agent, user: caller.user, action, input: canonicalJson(rawInput),
      matched_rule: '-', decision: 'failed', approver: '-', outcome, jira_key: '-',
    });
    return { status: 'failed', error: outcome, ledgerRecord: seq };
  }
  if (seen.state === 'done') return { ...seen.result, repeated: true };
  if (seen.state === 'busy') return { status: 'in_progress', requestId };

  const result = await decideAndAct(action, rawInput, caller, deps, requestId);
  await deps.idempotency.save(requestId, result).catch((error) => console.log('idempotency save failed', errorText(error)));
  return result;
}

async function decideAndAct(
  action: ActionName,
  rawInput: ActionInput,
  caller: Caller,
  deps: GovernedDeps,
  requestId: string
): Promise<GovernedResult> {
  const reason = String(rawInput.reason ?? '').trim();
  const base = { platform: caller.platform, agent: caller.agent, user: caller.user, action };

  // 1. Validate. Bad input is recorded and goes no further.
  let input: ActionInput;
  try {
    input = validateInput(action, rawInput);
  } catch (error) {
    const outcome = `invalid input: ${errorText(error)}`;
    const { seq } = await deps.appendLedger({
      ...base, input: canonicalJson(rawInput), matched_rule: '-', decision: 'failed', approver: '-', outcome, jira_key: '-',
    });
    return { status: 'failed', error: outcome, ledgerRecord: seq };
  }
  const inputJson = canonicalJson({ ...input, reason: reason || undefined, request_id: requestId });

  // 2. Decide. If the policy page cannot be read, fail safe: needs approval.
  let decision: Decision;
  let release: (() => Promise<void>) | null = null; // set while we hold this vendor's spend lock
  let policyFields: Pick<LedgerEntry, 'policy_version' | 'policy_hash'> = {}; // which published version decided
  let shadow: string | null = null; // set when shadow mode is on and the draft disagrees
  const failSafe = (why: string): Decision => ({ risk: 'HIGH', approver: FAILSAFE_APPROVER, matchedRule: `${why}, so treated as HIGH` });
  try {
    const policy = await deps.loadPolicy();
    policyFields = { policy_version: policy.version, policy_hash: policy.hash };
    decision = decide(policy, action, input);
    // Shadow mode: decide again with the draft and note any disagreement. It never changes the decision.
    if (deps.loadShadow) {
      try {
        const draft = await deps.loadShadow();
        if (draft) shadow = shadowNote(decision, decide(draft.policy, action, input), draft.hash);
      } catch (error) {
        console.log('shadow policy unavailable', errorText(error));
      }
    }
    // 2b. A LOW spend may still be part of a larger split-up spend. Lock the vendor first. Without it, two
    // spends sent at the same moment would both read the history before either is written, and both
    // would pass. The lock is held until the ledger record is written (see the finally below).
    const lowSpend = action === 'approve_spend' && decision.risk === 'LOW';
    if (deps.loadHistory && lowSpend && deps.lockVendor) {
      try {
        release = await deps.lockVendor(String(input.vendor));
        if (!release) decision = failSafe('another spend for this vendor was being checked at the same moment');
      } catch (error) {
        decision = failSafe(`spend lock unavailable (${errorText(error)})`);
      }
    }
    // 2c. Read the recent history once (after the lock), for the split-spend and behaviour checks.
    // If it can't be read, fail safe.
    if (deps.loadHistory) {
      let history: LedgerRecord[] | null = null;
      try {
        history = await deps.loadHistory();
      } catch (error) {
        if (decision.risk === 'LOW') {
          decision = failSafe(lowSpend
            ? `spend history unavailable for the split-spend check (${errorText(error)})`
            : `ledger history unavailable for the behaviour checks (${errorText(error)})`);
        }
      }
      if (history) {
        const now = new Date();
        decision = checkSplitSpend(policy, action, input, decision, history, now);
        decision = await behaviourCheck(policy, history, now, decision);
      }
    }
  } catch (error) {
    decision = failSafe(`policy unavailable (${errorText(error)})`);
  }

  try {
    return await carryOut(decision);
  } finally {
    // If releasing fails, the lock simply expires on its own after a minute.
    if (release) await release().catch((error) => console.log('spend lock release failed', errorText(error)));
  }

  // 2d. Quarantine, rate, new-vendor and near-limit checks (policy/behaviour.ts). Only ever stricter.
  async function behaviourCheck(policy: Policy, history: LedgerRecord[], now: Date, current: Decision): Promise<Decision> {
    let quarantine: Quarantine | null = null;
    if (deps.quarantine) {
      try {
        quarantine = await deps.quarantine.latest(identityOf(caller));
      } catch (error) {
        return current.risk === 'LOW' ? failSafe(`quarantine list unavailable (${errorText(error)})`) : current;
      }
    }
    const result = checkBehaviour({ policy, action, input, caller, decision: current, history, quarantine, now });
    if (result.startQuarantine && deps.quarantine) {
      // If saving fails, this call is still HIGH, and the next denial tries again.
      await deps.quarantine.start(result.startQuarantine).catch((error) => console.log('quarantine save failed', errorText(error)));
    }
    return result.decision;
  }

  // 3. Act on the decision and write exactly one ledger record.
  async function carryOut(decision: Decision): Promise<GovernedResult> {
    const ruleFields = {
      input: inputJson,
      matched_rule: shadow ? `${decision.matchedRule} · ${shadow}` : decision.matchedRule,
      ...policyFields,
    };

    // 3a. BLOCK: always denied.
    if (decision.risk === 'BLOCK') {
      const { seq } = await deps.appendLedger({
        ...base, ...ruleFields, decision: 'denied', approver: '-', outcome: 'blocked by policy', jira_key: '-',
      });
      return { status: 'denied', ledgerRecord: seq, matchedRule: decision.matchedRule };
    }

    // 3b. HIGH: do not run it. Open a Jira approval and tell the agent it is pending.
    if (decision.risk === 'HIGH') {
      const approver = decision.approver ?? FAILSAFE_APPROVER;
      try {
        const { jiraKey } = await deps.createApproval({ action, input, inputJson, requestId, caller, decision, reason });
        const { seq } = await deps.appendLedger({
          ...base, ...ruleFields, decision: 'pending_approval', approver, outcome: 'waiting for approval', jira_key: jiraKey,
        });
        return { status: 'pending_approval', jiraKey, approver, ledgerRecord: seq, matchedRule: decision.matchedRule };
      } catch (error) {
        const outcome = `could not create approval: ${errorText(error)}`;
        const { seq } = await deps.appendLedger({ ...base, ...ruleFields, decision: 'failed', approver, outcome, jira_key: '-' });
        return { status: 'failed', error: outcome, ledgerRecord: seq };
      }
    }

    // 3c. LOW: run it now, through the outbox (execution.ts), so it runs once and is always recorded.
    const run = await runAndRecord(deps, {
      requestId, action, input,
      entry: { ...base, ...ruleFields, approver: '-', jira_key: '-' },
      successDecision: 'allowed', failureDecision: 'failed',
    });
    return run.ok
      ? { status: 'done', summary: run.outcome, ledgerRecord: run.seq, matchedRule: decision.matchedRule }
      : { status: 'failed', error: run.outcome, ledgerRecord: run.seq };
  }
}
