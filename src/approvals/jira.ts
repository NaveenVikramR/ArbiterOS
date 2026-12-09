// Jira side of approvals: create the approval work item, comment on it, read the approver's comment.
// The app calls Jira as itself (asApp).

import api, { route } from '@forge/api';
import { formatInr } from '../actions/executors';
import { ApprovalRequest } from '../governed';
import { FAILSAFE_APPROVER } from '../policy/matcher';
import { APPROVAL_PROJECT_KEY } from './flow';
import { savePending } from './pending';
import { requestHash, shortHash } from './requestHash';
import { shortPolicyHash } from '../policy/lifecycle';
import type { PublishItemDetails } from '../policy/publishFlow';

async function jira(path: ReturnType<typeof route>, method = 'GET', body?: unknown) {
  const response = await api.asApp().requestJira(path, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`Jira ${method} failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  return response.status === 204 ? null : response.json();
}

// --- Atlassian Document Format (Jira's rich text) helpers ---
const text = (value: string, bold = false) => ({ type: 'text', text: value, ...(bold ? { marks: [{ type: 'strong' }] } : {}) });
const paragraph = (...content: object[]) => ({ type: 'paragraph', content });
const line = (label: string, value: string) => ({ type: 'listItem', content: [paragraph(text(`${label}: `, true), text(value || '-'))] });
const doc = (...content: object[]) => ({ type: 'doc', version: 1, content });

function adfToText(node: any): string {
  if (!node) return '';
  if (node.type === 'text') return node.text ?? '';
  return (node.content ?? []).map(adfToText).join(node.type === 'paragraph' ? '' : ' ').trim();
}

/** "approve_spend ₹2,40,000 for Acme Cloud" */
export function describeRequest(action: string, input: Record<string, unknown>): string {
  switch (action) {
    case 'approve_spend':
      return `approve_spend ${formatInr(Number(input.amount_inr))} for ${input.vendor}`;
    case 'grant_system_access':
      return `grant_system_access ${input.access_level} on ${input.system} for ${input.vendor}`;
    case 'create_vendor':
      return `create_vendor ${input.name} (data access: ${input.data_access_level})`;
    default:
      return `${action} for ${input.vendor ?? input.name ?? ''}`.trim();
  }
}

async function firstIssueTypeId(projectKey: string): Promise<string> {
  const data = await jira(route`/rest/api/3/issue/createmeta/${projectKey}/issuetypes`);
  const types: any[] = data?.issueTypes ?? data?.values ?? [];
  // Prefer a plain "Task"; otherwise any non-sub-task type (the list order is not guaranteed).
  const usable = types.find((t) => t.name === 'Task') ?? types.find((t) => !t.subtask);
  if (!usable) throw new Error(`project ${projectKey} not found or has no issue types (see README setup)`);
  return usable.id;
}

export async function createApproval(request: ApprovalRequest): Promise<{ jiraKey: string }> {
  const approverRole = request.decision.approver ?? FAILSAFE_APPROVER;
  const hash = requestHash(request.action, request.input, request.caller);
  const inputLines = Object.entries(request.input).map(([key, value]) =>
    line(key, key === 'amount_inr' ? `${formatInr(Number(value))} (${value})` : String(value))
  );

  const issue = await jira(route`/rest/api/3/issue`, 'POST', {
    fields: {
      project: { key: APPROVAL_PROJECT_KEY },
      issuetype: { id: await firstIssueTypeId(APPROVAL_PROJECT_KEY) },
      summary: `Approval needed: ${describeRequest(request.action, request.input)}`.slice(0, 250),
      labels: ['agentgate', `approver-${approverRole}`.replace(/[^a-zA-Z0-9_-]/g, '-')],
      description: doc(
        paragraph(text('An AI agent asked to do something the policy marks as HIGH risk. Nothing has run yet.')),
        paragraph(text('Move this item to Approved to run it, or to Rejected (add a comment with the reason) to stop it.')),
        { type: 'bulletList', content: [
          line('Approver role', approverRole),
          line('Agent', request.caller.agent),
          line('Platform', request.caller.platform === 'rovo' ? 'Rovo' : 'External MCP client'),
          line('Requested for user', request.caller.user),
          line('Agent\'s stated reason', request.reason),
          line('Matched policy rule', request.decision.matchedRule),
          line('Request fingerprint', `${shortHash(hash)} (SHA-256 of the stored request, checked again before it runs)`),
        ] },
        paragraph(text('Inputs (stored by ArbiterOS; editing this ticket does not change what runs):', true)),
        { type: 'bulletList', content: inputLines }
      ),
    },
  });

  await savePending(issue.key, request, approverRole, hash);
  return { jiraKey: issue.key };
}

export async function addComment(issueKey: string, message: string): Promise<void> {
  await jira(route`/rest/api/3/issue/${issueKey}/comment`, 'POST', { body: doc(paragraph(text(message))) });
}

/** The newest comment written by the given person, as plain text. */
export async function latestComment(issueKey: string, byAccountId: string): Promise<string | null> {
  const data = await jira(route`/rest/api/3/issue/${issueKey}/comment?orderBy=-created&maxResults=50`);
  const comment = (data?.comments ?? []).find((c: any) => c.author?.accountId === byAccountId);
  const plain = comment ? adfToText(comment.body) : '';
  return plain || null;
}

export async function displayName(accountId: string): Promise<string> {
  try {
    const user = await jira(route`/rest/api/3/user?accountId=${accountId}`);
    return user?.displayName ?? accountId;
  } catch {
    return accountId; // a name is nice to have; never fail the approval over it
  }
}

/** The approval item for publishing the draft policy (see policy/publishFlow.ts). */
export async function createPublishItem(details: PublishItemDetails): Promise<{ jiraKey: string }> {
  const changes = details.dryRun.changed.slice(0, 15).map((c) =>
    line(`#${c.record} ${c.action}`, `${c.summary}: was ${c.before}, would be ${c.after}`)
  );
  const issue = await jira(route`/rest/api/3/issue`, 'POST', {
    fields: {
      project: { key: APPROVAL_PROJECT_KEY },
      issuetype: { id: await firstIssueTypeId(APPROVAL_PROJECT_KEY) },
      summary: `Policy change: publish the draft as version ${details.nextVersion}`,
      labels: ['agentgate', 'policy-publish'],
      description: doc(
        paragraph(text('Someone asked to publish the draft policy page as the live policy. Nothing changes until this is approved.')),
        paragraph(text('Two-person rule: the person who requested this and anyone who edited the draft cannot approve it. ' +
          'Move this item to Approved to publish, or to Rejected (add a comment with the reason) to keep the current policy.')),
        { type: 'bulletList', content: [
          line('Requested by', details.requestedByName),
          line('New version', `v${details.nextVersion}`),
          line('Content hash', `${shortPolicyHash(details.contentHash)} (SHA-256 of the draft table as it was dry-run)`),
          line('Dry run against past decisions', details.dryRun.summary),
        ] },
        ...(changes.length > 0
          ? [paragraph(text('Past decisions that would change:', true)), { type: 'bulletList', content: changes }]
          : [])
      ),
    },
  });
  return { jiraKey: issue.key };
}
