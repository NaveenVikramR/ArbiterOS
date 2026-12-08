// Loads the policy from its Confluence page, with a short cache.
// Editing the page takes effect within CACHE_MS, with no redeploy.

import { ACTION_NAMES } from '../actions/definitions';
import { createPage, findPageByTitle, firstGlobalSpaceId, ConfluencePage } from '../confluence';
import { parsePolicy, Policy } from './parser';
import { extractTableRows } from './table';

export const POLICY_PAGE_TITLE = 'AgentGate Policy';
const CACHE_MS = 10_000;

// The sample policy shipped with the app. Written once if the page does not exist yet.
const SAMPLE_POLICY_PAGE = `
<p>This page is the policy for AI agent actions governed by AgentGate. Every agent call (Rovo or MCP) is checked
against this table, top to bottom. The first matching row decides. Edit it like any page: changes apply on the next call.</p>
<p><strong>Condition</strong>: <code>field op value</code> with <code>&gt; &gt;= &lt; &lt;= = !=</code>, or <code>always</code>.
<strong>Risk</strong>: LOW runs immediately, HIGH waits for approval in Jira, BLOCK is always denied.
The <code>*</code> row is the catch-all. If a row cannot be read, that action needs approval.</p>
<table><tbody>
<tr><th>Action</th><th>Condition</th><th>Risk</th><th>Approver</th></tr>
<tr><td>approve_spend</td><td>amount_inr &gt; 100000</td><td>HIGH</td><td>finance-lead</td></tr>
<tr><td>approve_spend</td><td>amount_inr &lt;= 100000</td><td>LOW</td><td>-</td></tr>
<tr><td>grant_system_access</td><td>access_level = admin</td><td>HIGH</td><td>security-lead</td></tr>
<tr><td>grant_system_access</td><td>access_level = read</td><td>LOW</td><td>-</td></tr>
<tr><td>grant_system_access</td><td>access_level = write</td><td>BLOCK</td><td>-</td></tr>
<tr><td>create_vendor</td><td>data_access_level = sensitive</td><td>HIGH</td><td>legal-lead</td></tr>
<tr><td>create_vendor</td><td>data_access_level != sensitive</td><td>LOW</td><td>-</td></tr>
<tr><td>publish_vendor_page</td><td>always</td><td>LOW</td><td>-</td></tr>
<tr><td>*</td><td>(no matching rule)</td><td>HIGH</td><td>ops-lead</td></tr>
</tbody></table>`;

export interface LoadedPolicy {
  policy: Policy;
  page: ConfluencePage;
}

let cache: { value: LoadedPolicy; fetchedAt: number } | null = null;

/** Finds the policy page, creating it from the sample if it does not exist yet. */
export async function getPolicyPage(): Promise<ConfluencePage> {
  const existing = await findPageByTitle(POLICY_PAGE_TITLE);
  if (existing) return existing;
  await createPage(await firstGlobalSpaceId(), POLICY_PAGE_TITLE, SAMPLE_POLICY_PAGE);
  const created = await findPageByTitle(POLICY_PAGE_TITLE); // re-read to get the body and link
  if (!created) throw new Error('policy page was created but could not be read back');
  return created;
}

export async function loadPolicyWithPage(): Promise<LoadedPolicy> {
  if (cache && Date.now() - cache.fetchedAt < CACHE_MS) return cache.value;
  const page = await getPolicyPage();
  const policy = parsePolicy(extractTableRows(page.body), [...ACTION_NAMES]);
  cache = { value: { policy, page }, fetchedAt: Date.now() };
  return cache.value;
}

export async function loadPolicy(): Promise<Policy> {
  return (await loadPolicyWithPage()).policy;
}
