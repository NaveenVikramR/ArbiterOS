// governedExecute: the one gate every agent action goes through.
//
//   validate input -> policy decision (+ split-spend check) -> LOW: run it | HIGH: ask for approval | BLOCK: deny
//   -> write exactly one ledger record -> tell the agent what really happened
//
// Everything that talks to Forge (policy page, database, Jira) is passed in as `deps`,
// so this file is plain logic and the tests can call it directly.

import { ActionInput, ActionName, validateInput } from './actions/definitions';
import { decide, Decision, FAILSAFE_APPROVER } from './policy/matcher';
import { Policy } from './policy/parser';
import { canonicalJson, LedgerRecord } from './ledger/hash';
import { checkSplitSpend } from './policy/splitSpend';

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
}

export interface ApprovalRequest {
  action: ActionName;
  input: ActionInput;
  inputJson: string; // same text as the ledger's input field, so later records match exactly
  caller: Caller;
  decision: Decision;
  reason: string;
}

export interface GovernedDeps {
  loadPolicy(): Promise<Policy>; // throws if the policy page cannot be read
  execute(action: ActionName, input: ActionInput): Promise<string>; // returns a short summary of what was done
  createApproval(request: ApprovalRequest): Promise<{ jiraKey: string }>;
  appendLedger(entry: LedgerEntry): Promise<{ seq: number }>;
  // Past ledger records, for the split-spend check. Optional: without it the check is skipped.
  loadHistory?(): Promise<LedgerRecord[]>;
  // Short lock per vendor, so two spends for the same vendor are checked one after the other.
  // Returns a function that releases the lock, or null if another spend kept it busy too long.
  lockVendor?(vendor: string): Promise<(() => Promise<void>) | null>;
}

export type GovernedResult =
  | { status: 'done'; summary: string; ledgerRecord: number; matchedRule: string }
  | { status: 'pending_approval'; jiraKey: string; approver: string; ledgerRecord: number; matchedRule: string }
  | { status: 'denied'; ledgerRecord: number; matchedRule: string }
  | { status: 'failed'; error: string; ledgerRecord: number };

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function governedExecute(
  action: ActionName,
  rawInput: ActionInput,
  caller: Caller,
  deps: GovernedDeps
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
  const inputJson = canonicalJson({ ...input, reason: reason || undefined });

  // 2. Decide. If the policy page cannot be read, fail safe: needs approval.
  let decision: Decision;
  let release: (() => Promise<void>) | null = null; // set while we hold this vendor's spend lock
  const failSafe = (why: string): Decision => ({ risk: 'HIGH', approver: FAILSAFE_APPROVER, matchedRule: `${why}, so treated as HIGH` });
  try {
    const policy = await deps.loadPolicy();
    decision = decide(policy, action, input);
    // 2b. A LOW spend may still be part of a larger split-up spend.
    if (deps.loadHistory && action === 'approve_spend' && decision.risk === 'LOW') {
      // Lock the vendor first. Without it, two spends sent at the same moment would both read the
      // history before either is written, and both would pass. The lock is held until the ledger
      // record is written (see the finally below).
      if (deps.lockVendor) {
        try {
          release = await deps.lockVendor(String(input.vendor));
          if (!release) decision = failSafe('another spend for this vendor was being checked at the same moment');
        } catch (error) {
          decision = failSafe(`spend lock unavailable (${errorText(error)})`);
        }
      }
      // Fail safe if history cannot be read.
      if (decision.risk === 'LOW') {
        try {
          const history = await deps.loadHistory();
          decision = checkSplitSpend(policy, action, input, decision, history, new Date());
        } catch (error) {
          decision = failSafe(`spend history unavailable for the split-spend check (${errorText(error)})`);
        }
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

  // 3. Act on the decision and write exactly one ledger record.
  async function carryOut(decision: Decision): Promise<GovernedResult> {
    const ruleFields = { input: inputJson, matched_rule: decision.matchedRule };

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
        const { jiraKey } = await deps.createApproval({ action, input, inputJson, caller, decision, reason });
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

    // 3c. LOW: run it now.
    try {
      const summary = await deps.execute(action, input);
      const { seq } = await deps.appendLedger({
        ...base, ...ruleFields, decision: 'allowed', approver: '-', outcome: summary, jira_key: '-',
      });
      return { status: 'done', summary, ledgerRecord: seq, matchedRule: decision.matchedRule };
    } catch (error) {
      const outcome = `execution failed: ${errorText(error)}`;
      const { seq } = await deps.appendLedger({ ...base, ...ruleFields, decision: 'failed', approver: '-', outcome, jira_key: '-' });
      return { status: 'failed', error: outcome, ledgerRecord: seq };
    }
  }
}
