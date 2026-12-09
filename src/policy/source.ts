// Where the policy comes from (see lifecycle.ts for the whole flow).
//
//   Live policy  = the latest PUBLISHED version, stored in Forge SQL. The gate decides from this.
//   Draft page   = "ArbiterOS Policy (Draft)" in Confluence. People edit it; the gate never reads it.
//   Policy page  = "ArbiterOS Policy". The app rewrites it on every publish so people can read the live
//                  rules; edits made there are ignored.
//
// First run on an install that predates versions: the table on the policy page is imported as v1, so
// the rules in force don't change, and the draft page is created as a copy of it.

import { ACTION_NAMES } from '../actions/definitions';
import { ConfluencePage, createPage, findPageByTitle, firstGlobalSpaceId, updatePage } from '../confluence';
import { getShadow, insertVersion, latestVersion } from '../db/policyStore';
import { policyHash, PolicyVersion, shortPolicyHash } from './lifecycle';
import { parsePolicy, Policy } from './parser';
import { extractTableRows } from './table';

export const POLICY_PAGE_TITLE = 'ArbiterOS Policy';
export const DRAFT_PAGE_TITLE = 'ArbiterOS Policy (Draft)';
const CACHE_MS = 10_000;

// The sample policy shipped with the app, used when there is no policy page at all yet.
const SAMPLE_ROWS: string[][] = [
  ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
  ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
  ['grant_system_access', 'access_level = admin', 'HIGH', 'security-lead'],
  ['grant_system_access', 'access_level = read', 'LOW', '-'],
  ['grant_system_access', 'access_level = write', 'BLOCK', '-'],
  ['create_vendor', 'data_access_level = sensitive', 'HIGH', 'legal-lead'],
  ['create_vendor', 'data_access_level != sensitive', 'LOW', '-'],
  ['publish_vendor_page', 'always', 'LOW', '-'],
  ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
];

const HELP = `<p><strong>Condition</strong>: <code>field op value</code> with <code>&gt; &gt;= &lt; &lt;= = !=</code>, or <code>always</code>.
<strong>Risk</strong>: LOW runs immediately, HIGH waits for approval in Jira, BLOCK is always denied.
The first matching row decides; the <code>*</code> row is the catch-all. If a row cannot be read, that action needs approval.</p>`;

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function tableHtml(rows: string[][]): string {
  const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`).join('\n');
  return `<table><tbody>\n<tr><th>Action</th><th>Condition</th><th>Risk</th><th>Approver</th></tr>\n${body}\n</tbody></table>`;
}

function livePageBody(version: PolicyVersion): string {
  return `<p><strong>Live policy, version ${version.version}</strong> (hash ${shortPolicyHash(version.hash)}), published
${version.publishedAt.slice(0, 16).replace('T', ' ')} UTC. Requested by ${escapeHtml(version.requestedBy)}, approved by
${escapeHtml(version.approvedBy)}${version.jiraKey !== '-' ? ` (${version.jiraKey})` : ''}.</p>
<p>ArbiterOS writes this page on every publish. <strong>Edits here are ignored.</strong> To change the rules, edit the page
"${DRAFT_PAGE_TITLE}", dry-run it on the ArbiterOS admin page, and request a publish; someone who did not edit the
draft must approve it in Jira.</p>
${HELP}
${tableHtml(version.rows)}`;
}

function draftPageBody(rows: string[][]): string {
  return `<p><strong>Draft policy.</strong> Edit this table to propose changes. Nothing here is in force until it is
published: on the ArbiterOS admin page (Jira, Apps, ArbiterOS, Policy tab), dry-run the draft against past decisions,
then request a publish. Someone who did not edit the draft must approve it in Jira.</p>
${HELP}
${tableHtml(rows)}`;
}

// --- Pages ---

/** The live policy page (also the space where vendor pages go). Created from the sample if missing. */
export async function getPolicyPage(): Promise<ConfluencePage> {
  const existing = await findPageByTitle(POLICY_PAGE_TITLE);
  if (existing) return existing;
  await createPage(await firstGlobalSpaceId(), POLICY_PAGE_TITLE, `${HELP}\n${tableHtml(SAMPLE_ROWS)}`);
  const created = await findPageByTitle(POLICY_PAGE_TITLE); // re-read to get the body and link
  if (!created) throw new Error('policy page was created but could not be read back');
  return created;
}

/** Rewrites the live page to show this version. The SQL version is what counts; the page is a copy. */
export async function writeLivePage(version: PolicyVersion): Promise<void> {
  await updatePage(await getPolicyPage(), livePageBody(version));
}

/** The draft page, created as a copy of the live version if it doesn't exist yet. */
export async function getDraftPage(): Promise<ConfluencePage> {
  const existing = await findPageByTitle(DRAFT_PAGE_TITLE);
  if (existing) return existing;
  const live = await loadLiveVersion();
  await createPage((await getPolicyPage()).spaceId, DRAFT_PAGE_TITLE, draftPageBody(live.rows));
  const created = await findPageByTitle(DRAFT_PAGE_TITLE);
  if (!created) throw new Error('draft policy page was created but could not be read back');
  return created;
}

// --- Live policy ---

let cache: { version: PolicyVersion; policy: Policy; fetchedAt: number } | null = null;

export const parseRows = (rows: string[][]): Policy => parsePolicy(rows, [...ACTION_NAMES]);

/** The latest published version. On first use, imports the policy page's table as v1. */
export async function loadLiveVersion(): Promise<PolicyVersion> {
  const latest = await latestVersion();
  if (latest) return latest;
  const rows = extractTableRows((await getPolicyPage()).body);
  let imported: PolicyVersion;
  try {
    imported = await insertVersion({
      rows, hash: policyHash(rows), publishedAt: new Date().toISOString(),
      requestedBy: 'imported from the policy page', approvedBy: '-', jiraKey: '-', draftVersion: 0,
    });
  } catch (error) {
    const now = await latestVersion(); // another call imported it at the same moment
    if (!now) throw error;
    return now;
  }
  await writeLivePage(imported).catch((error) => console.log('live page write failed', String(error)));
  return imported;
}

/** The live policy, cached for 10 seconds. Carries its version number and hash for the ledger. */
export async function loadPolicy(): Promise<Policy> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_MS) return cache.policy;
  const version = await loadLiveVersion();
  const policy = { ...parseRows(version.rows), version: version.version, hash: version.hash };
  cache = { version, policy, fetchedAt: Date.now() };
  return policy;
}

/** Forget the cached policy (after a publish, so this instance uses the new version at once). */
export function clearPolicyCache(): void {
  cache = null;
  shadowCache = null;
}

// --- Draft ---

export interface LoadedDraft {
  page: ConfluencePage;
  rows: string[][];
  policy: Policy;
  hash: string;
}

export async function loadDraft(): Promise<LoadedDraft> {
  const page = await getDraftPage();
  const rows = extractTableRows(page.body);
  return { page, rows, policy: parseRows(rows), hash: policyHash(rows) };
}

// --- Shadow mode ---

let shadowCache: { value: { policy: Policy; hash: string } | null; fetchedAt: number } | null = null;

/** The draft being evaluated in shadow mode, or null if shadow mode is off or has ended. Cached 10 s. */
export async function loadShadow(): Promise<{ policy: Policy; hash: string } | null> {
  if (shadowCache && Date.now() - shadowCache.fetchedAt < CACHE_MS) return shadowCache.value;
  const row = await getShadow();
  const value = row && row.endsAt > Date.now() ? { policy: parseRows(row.rows), hash: row.hash } : null;
  shadowCache = { value, fetchedAt: Date.now() };
  return value;
}
