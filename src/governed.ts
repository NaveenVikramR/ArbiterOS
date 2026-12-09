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
  try {
    const policy = await deps.loadPolicy();
    decision = decide(policy, action, input);
    // 2b. A LOW spend may still be part of a larger split-up spend. Fail safe if history cannot be read.
    if (deps.loadHistory && action === 'approve_spend' && decision.risk === 'LOW') {
      let history: LedgerRecord[] | null = null;
      try {
        history = await deps.loadHistory();
      } catch (error) {
        decision = {
          risk: 'HIGH', approver: FAILSAFE_APPROVER,
          matchedRule: `spend history unavailable for the split-spend check (${errorText(error)}), so treated as HIGH`,
        };
      }
      if (history) decision = checkSplitSpend(policy, action, input, decision, history, new Date());
    }
  } catch (error) {
    decision = { risk: 'HIGH', approver: FAILSAFE_APPROVER, matchedRule: `policy unavailable (${errorText(error)}), so treated as HIGH` };
  }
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
