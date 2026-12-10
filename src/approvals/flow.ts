// What happens when someone moves an approval work item in Jira.
//
//   Approved -> check the stored request is unchanged and the policy does not now block it,
//               then run the STORED action (never anything typed into the ticket), comment the result
//   Rejected -> do not run it, log the approver's comment as the reason
//
// Self-approval: the Atlassian account the agent acted for can't approve the agent's own request. An agent
// can reach Jira through other tools as that account, so an approval by it proves no second person looked.
// The refusal is recorded and the request keeps waiting for someone else. An install with one person can
// allow it with the ALLOW_SELF_APPROVAL variable; the ledger then says the approval was a self-approval.
//
// Idempotency: before doing anything we "claim" the pending request with one conditional update
// (status 'pending' -> 'processing'). Only the call that wins the claim continues. If Jira delivers
// the same event twice, or someone moves the item Approved -> Rejected -> Approved, the second
// claim finds nothing in 'pending' and stops. So a request runs at most once.
//
// Like governed.ts, all Forge calls come in through `deps` so this file is plain, testable logic.

import { ActionInput, ActionName } from '../actions/definitions';
import { ExecutionDeps, runAndRecord } from '../execution';
import { Caller } from '../governed';
import { decide } from '../policy/matcher';
import { Policy } from '../policy/parser';
import { requestHash, shortHash } from './requestHash';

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
  requestId: string | null; // null for requests stored before request IDs existed
  requestHash: string | null; // SHA-256 of { action, input, caller } when the item was created; null for older requests
}

// execute(), appendLedger() and the optional outbox come from ExecutionDeps.
export interface ApprovalDeps extends ExecutionDeps {
  /** Atomically moves the request from 'pending' to 'processing'. Returns it only if THIS call won. */
  claim(jiraKey: string): Promise<PendingRequest | null>;
  finish(jiraKey: string, status: 'done' | 'rejected' | 'failed', result: string): Promise<void>;
  /** Puts a claimed request back to 'pending' (after a refused self-approval). */
  unclaim?(jiraKey: string): Promise<void>;
  allowSelfApproval?: boolean;
  // The current policy, to re-decide before running. Optional: without it the recheck is skipped.
  loadPolicy?(): Promise<Policy>;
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
  | { handled: true; decision: 'approved' | 'rejected' | 'denied' | 'failed'; ledgerRecord: number };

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
  const selfApproval = approved && change.actorAccountId === request.caller.user;
  const approver = `${approverName} (${request.approverRole})${selfApproval ? ', self-approval allowed on this install' : ''}`;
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

  // Approved. Check 0: not by the account the agent acted for, unless this install allows it.
  if (selfApproval && !deps.allowSelfApproval) {
    const outcome = `approval by ${approverName} not accepted: it is the account the agent acted for (self-approval); ` +
      `the request is still waiting for someone else`;
    const { seq } = await deps.appendLedger({ ...base, approver: `${approverName} (${request.approverRole})`, decision: 'denied', outcome });
    if (deps.unclaim) await deps.unclaim(request.jiraKey);
    else await deps.finish(request.jiraKey, 'rejected', outcome);
    await deps.addComment(change.issueKey,
      `ArbiterOS: ${approverName} can't approve this, because the agent made the request as their account. ` +
      `Nothing was executed. Someone else must approve it. Ledger record #${seq}.`);
    return { handled: true, decision: 'denied', ledgerRecord: seq };
  }

  // Check 1: the stored request must be exactly what was put up for approval.
  if (request.requestHash) {
    const now = requestHash(request.action, request.input, request.caller);
    if (now !== request.requestHash) {
      const outcome = `not executed: the stored request changed after approval was requested ` +
        `(fingerprint ${shortHash(request.requestHash)} then, ${shortHash(now)} now)`;
      const { seq } = await deps.appendLedger({ ...base, decision: 'failed', outcome });
      await deps.finish(request.jiraKey, 'failed', outcome);
      await deps.addComment(change.issueKey, `ArbiterOS: approved by ${approverName}, but ${outcome}. Ledger record #${seq}.`);
      return { handled: true, decision: 'failed', ledgerRecord: seq };
    }
  }

  // Check 2: re-decide under the current policy; the stricter decision wins. The request was HIGH and a
  // person has approved it, so only a BLOCK can still stop it. If the policy can't be read, the fail-safe
  // answer is HIGH, which this approval already satisfies, so it goes ahead.
  let policyFields: { policy_version?: number; policy_hash?: string } = {}; // the version that rechecked it
  if (deps.loadPolicy) {
    let now: ReturnType<typeof decide> | null = null;
    try {
      const policy = await deps.loadPolicy();
      policyFields = { policy_version: policy.version, policy_hash: policy.hash };
      now = decide(policy, request.action, request.input);
    } catch (error) {
      console.log('policy recheck skipped', errorText(error));
    }
    if (now?.risk === 'BLOCK') {
      const outcome = `not executed: approved in Jira, but the policy now blocks this action`;
      const { seq } = await deps.appendLedger({ ...base, ...policyFields, matched_rule: now.matchedRule, decision: 'denied', outcome });
      await deps.finish(request.jiraKey, 'rejected', outcome);
      await deps.addComment(change.issueKey,
        `ArbiterOS: approved by ${approverName}, but the policy changed while this was waiting and now blocks it ` +
        `(${now.matchedRule}). Nothing was executed. Ledger record #${seq}.`);
      return { handled: true, decision: 'denied', ledgerRecord: seq };
    }
  }

  // Run exactly what was stored, through the outbox (execution.ts), so it runs once and is always recorded.
  const run = await runAndRecord(deps, {
    requestId: request.requestId ?? `jira-${request.jiraKey}`,
    action: request.action,
    input: request.input,
    entry: { ...base, ...policyFields },
    successDecision: 'approved',
    failureDecision: 'approved', // still an approved request; the outcome says the run failed
  });
  await deps.finish(request.jiraKey, run.ok ? 'done' : 'failed', run.outcome);
  await deps.addComment(
    change.issueKey,
    run.ok
      ? `ArbiterOS: approved by ${approverName} and executed. Result: ${run.outcome}. Ledger record #${run.seq}.`
      : `ArbiterOS: approved by ${approverName}, but execution failed: ${run.outcome}. Ledger record #${run.seq}.`
  );
  return { handled: true, decision: 'approved', ledgerRecord: run.seq };
}
