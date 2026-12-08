// What happens when someone moves an approval work item in Jira.
//
//   Approved -> run the STORED action (never anything typed into the ticket), comment the result
//   Rejected -> do not run it, log the approver's comment as the reason
//
// Idempotency: before doing anything we "claim" the pending request with one conditional update
// (status 'pending' -> 'processing'). Only the call that wins the claim continues. If Jira delivers
// the same event twice, or someone moves the item Approved -> Rejected -> Approved, the second
// claim finds nothing in 'pending' and stops. So a request runs at most once.
//
// Like governed.ts, all Forge calls come in through `deps` so this file is plain, testable logic.

import { ActionInput, ActionName } from '../actions/definitions';
import { Caller, LedgerEntry } from '../governed';

export const APPROVAL_PROJECT_KEY = 'AGENTGATE';
const APPROVED_STATUSES = ['approved'];
const REJECTED_STATUSES = ['rejected', 'declined'];

export interface PendingRequest {
  jiraKey: string;
  action: ActionName;
  input: ActionInput; // exactly what the agent sent, validated, stored server-side
  inputJson: string; // the same input as it was written to the ledger
  caller: Caller;
  matchedRule: string;
  approverRole: string;
}

export interface ApprovalDeps {
  /** Atomically moves the request from 'pending' to 'processing'. Returns it only if THIS call won. */
  claim(jiraKey: string): Promise<PendingRequest | null>;
  finish(jiraKey: string, status: 'done' | 'rejected' | 'failed', result: string): Promise<void>;
  execute(action: ActionName, input: ActionInput): Promise<string>;
  appendLedger(entry: LedgerEntry): Promise<{ seq: number }>;
  addComment(jiraKey: string, text: string): Promise<void>;
  latestComment(jiraKey: string, byAccountId: string): Promise<string | null>;
  displayName(accountId: string): Promise<string>;
}

export interface StatusChange {
  issueKey: string;
  projectKey: string;
  toStatus: string;
  actorAccountId: string; // who moved the item
}

export type ApprovalOutcome =
  | { handled: false; why: string }
  | { handled: true; decision: 'approved' | 'rejected'; ledgerRecord: number };

/** Pulls the status change out of a Forge avi:jira:updated:issue event. Returns null if status did not change. */
export function statusChangeFromEvent(event: any): StatusChange | null {
  const items: any[] = event?.changelog?.items ?? [];
  const change = items.find((item) => item.field === 'status');
  if (!change) return null;
  return {
    issueKey: String(event?.issue?.key ?? ''),
    projectKey: String(event?.issue?.fields?.project?.key ?? String(event?.issue?.key ?? '').split('-')[0]),
    toStatus: String(change.toString ?? ''),
    actorAccountId: String(event?.atlassianId ?? event?.user?.accountId ?? 'unknown'),
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function handleStatusChange(change: StatusChange | null, deps: ApprovalDeps): Promise<ApprovalOutcome> {
  if (!change) return { handled: false, why: 'not a status change' };
  if (change.projectKey !== APPROVAL_PROJECT_KEY) return { handled: false, why: 'not an approval project item' };

  const status = change.toStatus.trim().toLowerCase();
  const approved = APPROVED_STATUSES.includes(status);
  const rejected = REJECTED_STATUSES.includes(status);
  if (!approved && !rejected) return { handled: false, why: `status "${change.toStatus}" is not a decision` };

  const request = await deps.claim(change.issueKey);
  if (!request) return { handled: false, why: 'no pending request (already decided, or not created by the app)' };

  const approverName = await deps.displayName(change.actorAccountId);
  const approver = `${approverName} (${request.approverRole})`;
  const base = {
    platform: request.caller.platform,
    agent: request.caller.agent,
    user: request.caller.user,
    action: request.action,
    input: request.inputJson,
    matched_rule: request.matchedRule,
    approver,
    jira_key: request.jiraKey,
  };

  if (rejected) {
    const comment = await deps.latestComment(change.issueKey, change.actorAccountId);
    const reason = comment ?? 'no comment given';
    const outcome = `rejected, not executed. Reason: ${reason}`; // the ledger keeps the comment exactly as written
    const { seq } = await deps.appendLedger({ ...base, decision: 'rejected', outcome });
    await deps.finish(request.jiraKey, 'rejected', outcome);
    // Drop the approver's own final full stop so the Jira comment doesn't read "done.. Ledger record".
    await deps.addComment(change.issueKey,
      `ArbiterOS: rejected by ${approverName}. The action was not executed. Reason: ${reason.replace(/[.\s]+$/, '')}. Ledger record #${seq}.`);
    return { handled: true, decision: 'rejected', ledgerRecord: seq };
  }

  // Approved: run exactly what was stored when the agent asked.
  let outcome: string;
  let finalStatus: 'done' | 'failed';
  try {
    outcome = await deps.execute(request.action, request.input);
    finalStatus = 'done';
  } catch (error) {
    outcome = `execution failed: ${errorText(error)}`;
    finalStatus = 'failed';
  }
  const { seq } = await deps.appendLedger({ ...base, decision: 'approved', outcome });
  await deps.finish(request.jiraKey, finalStatus, outcome);
  await deps.addComment(
    change.issueKey,
    finalStatus === 'done'
      ? `ArbiterOS: approved by ${approverName} and executed. Result: ${outcome}. Ledger record #${seq}.`
      : `ArbiterOS: approved by ${approverName}, but execution failed: ${outcome}. Ledger record #${seq}.`
  );
  return { handled: true, decision: 'approved', ledgerRecord: seq };
}
