// Forge entry points. Each handler is a thin wrapper: work out the caller, then hand over to governedExecute.

import { ActionName } from './actions/definitions';
import { executeAction, formatInr } from './actions/executors';
import { handleStatusChange, statusChangeFromEvent } from './approvals/flow';
import { addComment, createApproval, displayName, latestComment } from './approvals/jira';
import { claim, finish, unclaim } from './approvals/pending';
import { callerFromForge } from './caller';
import { governedExecute, GovernedDeps, GovernedResult } from './governed';
import { filterRecords, toAuditView } from './ledger/audit';
import { anchorNow, verifyAll } from './ledger/anchorPage';
import { appendLedger, readLedger, readLedgerSince } from './ledger/store';
import { latestQuarantine, startQuarantine } from './db/quarantine';
import { lockVendor } from './db/spendLock';
import {
  claimForRecovery, finishExecution, idempotency, ledgerRecordFor, saveKeyedResult, startExecution, stuckExecutions,
} from './db/executions';
import { recoverExecutions } from './execution';
import { runTamper } from './ledger/tamper';
import { clearPolicyCache, loadPolicy, loadShadow, writeLivePage } from './policy/source';
import { handlePublishStatusChange } from './policy/publishFlow';
import { claimPublish, finishPublish, getPublishRequest, insertVersion } from './db/policyStore';

// Backend for the admin page (src/frontend/index.tsx).
export { handler as uiResolver } from './ui/resolver';

const deps: GovernedDeps = {
  loadPolicy, execute: executeAction, createApproval, appendLedger, lockVendor,
  // The split-spend and behaviour checks look back at most 24 hours.
  loadHistory: () => readLedgerSince(new Date(Date.now() - 24 * 3600_000)),
  quarantine: { latest: latestQuarantine, start: startQuarantine },
  startExecution, finishExecution, idempotency, loadShadow,
};

// What the agent reads back. The message says plainly what did and did not happen.
function toAgentReply(action: ActionName, input: Record<string, unknown>, result: GovernedResult & { repeated?: boolean }) {
  const reply = toReply(action, input, result);
  if (!result.repeated) return reply;
  return {
    ...reply, repeated: true,
    message: `Same idempotency_key as an earlier call: this is that call's result, nothing ran again. ${reply.message}`,
  };
}

function toReply(action: ActionName, input: Record<string, unknown>, result: GovernedResult) {
  switch (result.status) {
    case 'done':
      return { status: 'done', message: `Done: ${result.summary}.`, rule: result.matchedRule, ledgerRecord: result.ledgerRecord };
    case 'pending_approval': {
      const what = action === 'approve_spend' ? `${action} ${formatInr(Number(input.amount_inr))}` : action;
      return {
        status: 'pending_approval',
        message: `NOT done yet: ${what} needs approval by ${result.approver}. Approval item: ${result.jiraKey}. It will run automatically if approved.`,
        jiraKey: result.jiraKey, rule: result.matchedRule, ledgerRecord: result.ledgerRecord,
      };
    }
    case 'denied':
      return { status: 'denied', message: `Denied by policy. Nothing was done.`, rule: result.matchedRule, ledgerRecord: result.ledgerRecord };
    case 'failed':
      return { status: 'failed', message: `Failed, nothing was done: ${result.error}`, ledgerRecord: result.ledgerRecord };
    case 'in_progress':
      return {
        status: 'in_progress',
        message: 'A call with this idempotency_key is still being processed. Nothing new was started. Ask again in a minute with the same key to get its result.',
      };
  }
}

function handler(action: ActionName) {
  return async (payload: any, context: any) => {
    const { context: _forgeContext, ...input } = payload ?? {};
    const result = await governedExecute(action, input, callerFromForge(payload, context), deps);
    return toAgentReply(action, input, result);
  };
}

export const createVendor = handler('create_vendor');
export const approveSpend = handler('approve_spend');
export const grantSystemAccess = handler('grant_system_access');
export const publishVendorPage = handler('publish_vendor_page');

// --- Auditor actions (read-only; they are not governed actions and are not themselves logged) ---

export async function queryLedger(payload: any) {
  const matches = filterRecords(await readLedger(), {
    action: payload?.action, decision: payload?.decision, text: payload?.text, limit: payload?.limit,
  });
  return {
    found: matches.length,
    note: 'Cite records by their "record" ID, e.g. #3. Newest first.',
    records: matches.map(toAuditView),
  };
}

// Checks the hash chain AND the anchors written to Confluence.
export async function verifyLedgerAction() {
  const { level, ok, count, brokenAt, message } = await verifyAll();
  return { level, ok, count, brokenAt, message };
}

// Scheduled trigger (hourly): copy the latest ledger hash to the anchors page, if there is anything new.
export async function anchorLedgerScheduled() {
  try {
    const result = await anchorNow();
    console.log('anchor', result.status, result.seq ?? '');
  } catch (error) {
    // No retry: the next hourly run tries again.
    console.log('anchor failed', String((error as Error)?.message ?? error).slice(0, 200));
  }
}

// DEV-ONLY: lets the demo show that verification catches tampering (see ledger/tamper.ts).
export async function tamperLedger(payload: any) {
  return runTamper(payload?.record_number, payload?.mode);
}

// Jira trigger: an approval work item changed. Only status moves to Approved / Rejected do anything.
// A policy publish item is handled by policy/publishFlow.ts; every other item by approvals/flow.ts.
export async function onIssueUpdated(event: any) {
  const change = statusChangeFromEvent(event);
  const publish = await handlePublishStatusChange(change, {
    getPublishRequest, claimPublish, finishPublish, insertVersion, writeLivePage, clearPolicyCache,
    appendLedger, addComment, latestComment, displayName,
  });
  if (publish.handled) {
    console.log('policy publish trigger', event?.issue?.key, JSON.stringify(publish));
    return;
  }
  const outcome = await handleStatusChange(change, {
    claim, finish, unclaim, execute: executeAction, appendLedger, addComment, latestComment, displayName,
    loadPolicy, startExecution, finishExecution,
    allowSelfApproval: process.env.ALLOW_SELF_APPROVAL === 'true', // a Forge variable, for one-person installs
  });
  console.log('approval trigger', event?.issue?.key, JSON.stringify(outcome));
}

// Scheduled trigger (every five minutes): finish any action whose run was interrupted (see execution.ts).
export async function recoverExecutionsScheduled() {
  try {
    const log = await recoverExecutions(
      { stuckExecutions, claimForRecovery, ledgerRecordFor, execute: executeAction, appendLedger, finishExecution, saveKeyedResult },
      new Date()
    );
    if (log.length > 0) console.log('recovery', log.join(' | ').slice(0, 1000));
  } catch (error) {
    console.log('recovery failed', String((error as Error)?.message ?? error).slice(0, 200));
  }
}
