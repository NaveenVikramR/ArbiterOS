// Publishing the draft policy: request (admin page) -> second person approves in Jira -> new version.
//
// Like governed.ts and approvals/flow.ts, all Forge calls come in through `deps`, so this is plain logic.

import { LedgerEntry } from '../governed';
import { canonicalJson, LedgerRecord } from '../ledger/hash';
import { policyHash, PolicyVersion, shortPolicyHash, summarizeDryRun, twoPersonRefusal } from './lifecycle';
import { Policy } from './parser';
import { replayLedger, ReplayChange } from './replay';
import type { PublishRequest } from '../db/policyStore';
import type { StatusChange } from '../approvals/flow';
import { APPROVAL_PROJECT_KEY } from '../approvals/flow';

export const PUBLISH_ACTION = 'publish_policy';
export const TWO_PERSON_RULE =
  'two-person rule: publishing a policy needs approval by someone who neither requested it nor edited the draft';

export interface DraftSnapshot {
  rows: string[][];
  policy: Policy;
  hash: string;
  pageId: string;
  pageVersion: number;
}

export interface DryRun {
  checked: number;
  changed: ReplayChange[];
  summary: string; // "3 past spends would now run without approval, ..."
  sameAsLive: boolean;
}

export function dryRun(draft: DraftSnapshot, live: PolicyVersion, records: LedgerRecord[]): DryRun {
  const { checked, changed } = replayLedger(draft.policy, records);
  return { checked, changed, summary: summarizeDryRun(checked, changed), sameAsLive: draft.hash === live.hash };
}

// --- 1. Request a publish (from the admin page) ---

export interface PublishItemDetails {
  nextVersion: number;
  contentHash: string;
  requestedByName: string;
  dryRun: DryRun;
}

export interface RequestPublishDeps {
  loadDraft(): Promise<DraftSnapshot>;
  loadLiveVersion(): Promise<PolicyVersion>;
  pendingPublish(): Promise<PublishRequest | null>;
  readLedger(): Promise<LedgerRecord[]>;
  editorsSince(pageId: string, afterVersion: number): Promise<string[]>;
  displayName(accountId: string): Promise<string>;
  createPublishItem(details: PublishItemDetails): Promise<{ jiraKey: string }>;
  savePublishRequest(request: Omit<PublishRequest, 'status' | 'createdAt'>): Promise<void>;
  appendLedger(entry: LedgerEntry): Promise<{ seq: number }>;
}

export type RequestPublishResult = { ok: true; jiraKey: string; message: string } | { ok: false; error: string };

export async function requestPublish(deps: RequestPublishDeps, accountId: string): Promise<RequestPublishResult> {
  const [draft, live, pending] = await Promise.all([deps.loadDraft(), deps.loadLiveVersion(), deps.pendingPublish()]);
  if (pending) return { ok: false, error: `${pending.jiraKey} is already waiting for approval; decide that one first.` };
  if (draft.policy.errors.length > 0) {
    return { ok: false, error: `The draft has ${draft.policy.errors.length} row(s) that can't be read. Fix them before publishing.` };
  }
  if (draft.policy.rules.length === 0) return { ok: false, error: 'The draft has no rules.' };
  const run = dryRun(draft, live, await deps.readLedger());
  if (run.sameAsLive) return { ok: false, error: `The draft is the same as the live policy (v${live.version}); nothing to publish.` };

  // Everyone who saved the draft since the version that was last published. If the page is older than
  // that version (it was deleted and recreated), take all its authors.
  const after = draft.pageVersion > live.draftVersion ? live.draftVersion : 0;
  const editors = await deps.editorsSince(draft.pageId, after);
  const requestedByName = await deps.displayName(accountId);

  const { jiraKey } = await deps.createPublishItem({ nextVersion: live.version + 1, contentHash: draft.hash, requestedByName, dryRun: run });
  await deps.savePublishRequest({
    jiraKey, rows: draft.rows, contentHash: draft.hash, draftVersion: draft.pageVersion,
    requestedById: accountId, requestedByName, editors, dryRun: run.summary,
  });
  await deps.appendLedger({
    platform: 'admin', agent: 'ArbiterOS admin page', user: accountId, action: PUBLISH_ACTION,
    input: canonicalJson({ content_hash: draft.hash, draft_page_version: draft.pageVersion, replaces: `v${live.version}` }),
    matched_rule: TWO_PERSON_RULE, decision: 'pending_approval', approver: 'anyone but the requester and draft editors',
    outcome: `waiting for approval. Dry run: ${run.summary}`, jira_key: jiraKey,
    policy_version: live.version, policy_hash: live.hash,
  });
  return { ok: true, jiraKey, message: `Publish requested: ${jiraKey}. Someone who did not edit the draft must approve it in Jira.` };
}

// --- 2. The Jira item is approved or rejected ---

export interface PublishDecisionDeps {
  getPublishRequest(jiraKey: string): Promise<PublishRequest | null>;
  claimPublish(jiraKey: string): Promise<boolean>;
  finishPublish(jiraKey: string, status: 'published' | 'rejected' | 'failed'): Promise<void>;
  insertVersion(entry: Omit<PolicyVersion, 'version'>): Promise<PolicyVersion>;
  writeLivePage(version: PolicyVersion): Promise<void>;
  clearPolicyCache(): void;
  appendLedger(entry: LedgerEntry): Promise<{ seq: number }>;
  addComment(jiraKey: string, text: string): Promise<void>;
  latestComment(jiraKey: string, byAccountId: string): Promise<string | null>;
  displayName(accountId: string): Promise<string>;
}

export type PublishOutcome =
  | { handled: false } // not a policy publish item: the action approval flow handles it
  | { handled: true; result: 'published' | 'rejected' | 'refused' | 'failed' | 'already decided'; ledgerRecord?: number };

const APPROVED = ['approved'];
const REJECTED = ['rejected', 'declined'];

export async function handlePublishStatusChange(change: StatusChange | null, deps: PublishDecisionDeps): Promise<PublishOutcome> {
  if (!change || change.projectKey !== APPROVAL_PROJECT_KEY) return { handled: false };
  const status = change.toStatus.trim().toLowerCase();
  const approved = APPROVED.includes(status);
  if (!approved && !REJECTED.includes(status)) return { handled: false };

  const request = await deps.getPublishRequest(change.issueKey);
  if (!request) return { handled: false };
  if (request.status !== 'pending') return { handled: true, result: 'already decided' };

  const name = await deps.displayName(change.actorAccountId);
  const base = {
    platform: 'admin', agent: 'ArbiterOS admin page', user: request.requestedById, action: PUBLISH_ACTION,
    input: canonicalJson({ content_hash: request.contentHash, draft_page_version: request.draftVersion }),
    matched_rule: TWO_PERSON_RULE, approver: name, jira_key: request.jiraKey,
  };

  // The two-person rule is checked before claiming, so the request stays pending for someone else.
  if (approved) {
    const refusal = twoPersonRefusal(change.actorAccountId, request.requestedById, request.editors);
    if (refusal) {
      const outcome = `approval by ${name} not accepted (${refusal}); the request is still waiting for someone else`;
      const { seq } = await deps.appendLedger({ ...base, decision: 'denied', outcome });
      await deps.addComment(change.issueKey,
        `ArbiterOS: ${name} can't approve this publish because ${refusal}. Nothing was published. ` +
        `Move the item back and ask someone who did not edit the draft to approve it. Ledger record #${seq}.`);
      return { handled: true, result: 'refused', ledgerRecord: seq };
    }
  }

  if (!(await deps.claimPublish(request.jiraKey))) return { handled: true, result: 'already decided' };

  if (!approved) {
    const reason = (await deps.latestComment(change.issueKey, change.actorAccountId)) ?? 'no comment given';
    const outcome = `rejected, not published. Reason: ${reason}`;
    const { seq } = await deps.appendLedger({ ...base, decision: 'rejected', outcome });
    await deps.finishPublish(request.jiraKey, 'rejected');
    await deps.addComment(change.issueKey, `ArbiterOS: publish rejected by ${name}. The live policy is unchanged. Ledger record #${seq}.`);
    return { handled: true, result: 'rejected', ledgerRecord: seq };
  }

  // Publish exactly the snapshot that was dry-run, after checking it wasn't changed in the database.
  const hash = policyHash(request.rows);
  if (hash !== request.contentHash) {
    const outcome = `not published: the stored draft changed after the publish was requested ` +
      `(hash ${shortPolicyHash(request.contentHash)} then, ${shortPolicyHash(hash)} now)`;
    const { seq } = await deps.appendLedger({ ...base, decision: 'failed', outcome });
    await deps.finishPublish(request.jiraKey, 'failed');
    await deps.addComment(change.issueKey, `ArbiterOS: ${outcome}. Ledger record #${seq}.`);
    return { handled: true, result: 'failed', ledgerRecord: seq };
  }

  const version = await deps.insertVersion({
    rows: request.rows, hash, publishedAt: new Date().toISOString(), requestedBy: request.requestedByName,
    approvedBy: name, jiraKey: request.jiraKey, draftVersion: request.draftVersion,
  });
  deps.clearPolicyCache();
  let pageNote = '';
  await deps.writeLivePage(version).catch((error) => {
    pageNote = ' (the policy page copy could not be updated; the published version is in force anyway)';
    console.log('live page write failed', String(error));
  });
  const outcome = `published as v${version.version} (hash ${shortPolicyHash(hash)})${pageNote}`;
  const { seq } = await deps.appendLedger({ ...base, decision: 'approved', outcome, policy_version: version.version, policy_hash: hash });
  await deps.finishPublish(request.jiraKey, 'published');
  await deps.addComment(change.issueKey,
    `ArbiterOS: approved by ${name}. The draft is now the live policy, version ${version.version} ` +
    `(hash ${shortPolicyHash(hash)}). New decisions use it within 10 seconds. Ledger record #${seq}.`);
  return { handled: true, result: 'published', ledgerRecord: seq };
}
