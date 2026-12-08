// Forge entry points. Each handler is a thin wrapper: work out the caller, then hand over to governedExecute.

import { ActionName } from './actions/definitions';
import { executeAction, formatInr } from './actions/executors';
import { handleStatusChange, statusChangeFromEvent } from './approvals/flow';
import { addComment, createApproval, displayName, latestComment } from './approvals/jira';
import { claim, finish } from './approvals/pending';
import { callerFromForge } from './caller';
import { governedExecute, GovernedDeps, GovernedResult } from './governed';
import { getAppContext } from '@forge/api';
import { describeVerify, filterRecords, restoredOutcome, tamperAllowed, tamperedOutcome, toAuditView } from './ledger/audit';
import { appendLedger, readLedger, setOutcomeUnsafe, verifyLedger } from './ledger/store';
import { loadPolicy } from './policy/source';

// Backend for the admin page (src/frontend/index.tsx).
export { handler as uiResolver } from './ui/resolver';

const deps: GovernedDeps = { loadPolicy, execute: executeAction, createApproval, appendLedger };

// What the agent reads back. The message says plainly what did and did not happen.
function toAgentReply(action: ActionName, input: Record<string, unknown>, result: GovernedResult) {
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

export async function verifyLedgerAction() {
  const result = await verifyLedger();
  return { ...result, message: describeVerify(result) };
}

// DEV-ONLY: lets the demo show that verify_ledger catches an edited record.
export async function tamperLedger(payload: any) {
  const environment = getAppContext().environmentType;
  if (!tamperAllowed(environment)) {
    return { status: 'refused', message: `Tampering is only available in the development environment (this is ${environment}).` };
  }
  const seq = Number(payload?.record_number);
  if (!Number.isInteger(seq) || seq < 1) return { status: 'failed', message: 'record_number must be a whole number such as 3.' };
  const restore = String(payload?.mode ?? '').toLowerCase() === 'restore';
  const outcome = await setOutcomeUnsafe(seq, restore ? restoredOutcome : tamperedOutcome);
  if (outcome === null) return { status: 'failed', message: `There is no record #${payload?.record_number}.` };
  return {
    status: restore ? 'restored' : 'tampered',
    message: restore
      ? `Record #${seq} restored to its original outcome. Run verify_ledger to confirm the chain is intact again.`
      : `Record #${seq} was edited directly in the database (hash NOT updated). Run verify_ledger to see it caught.`,
    outcome,
  };
}

// Jira trigger: an approval work item changed. Only status moves to Approved / Rejected do anything.
export async function onIssueUpdated(event: any) {
  const outcome = await handleStatusChange(statusChangeFromEvent(event), {
    claim, finish, execute: executeAction, appendLedger, addComment, latestComment, displayName,
  });
  console.log('approval trigger', event?.issue?.key, JSON.stringify(outcome));
}
