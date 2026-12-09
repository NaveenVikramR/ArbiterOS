// What each action actually does once it is allowed (LOW, or later after approval).
// "Executing" is deliberately simple: rows in Forge SQL, plus a Confluence page for publish_vendor_page.
//
// Each row stores the request ID it was written for, under a unique index. Running the same request
// again (a retry, or the recovery job after a crash) finds that row and adds nothing.
// publish_vendor_page needs no key: it rewrites the same page, so running it twice gives the same result.

import { sql } from '@forge/sql';
import { ensureSchema } from '../db/schema';
import { createPage, findPageByTitle, updatePage } from '../confluence';
import { getPolicyPage } from '../policy/source';
import { ActionInput, ActionName, formatInr } from './definitions';

export { formatInr }; // lives in definitions.ts so pure modules can use it

interface VendorRow {
  name: string;
  category: string;
  country: string;
  contact: string;
  data_access_level: string;
}

async function findVendor(name: string): Promise<VendorRow> {
  const result = await sql.prepare<VendorRow>('SELECT * FROM vendors WHERE LOWER(name) = LOWER(?)').bindParams(name).execute();
  const vendor = result.rows[0];
  if (!vendor) throw new Error(`vendor "${name}" does not exist yet; create it first`);
  return vendor;
}

type KeyedTable = 'vendors' | 'spends' | 'access_grants'; // fixed names, never from input

/** Has this request already written its row? */
async function alreadyDone(table: KeyedTable, requestId: string | null): Promise<boolean> {
  if (!requestId) return false;
  const result = await sql.prepare(`SELECT id FROM ${table} WHERE request_id = ?`).bindParams(requestId).execute();
  return result.rows.length > 0;
}

/** Runs the INSERT; if it hits the unique request ID because a parallel run got there first, that counts as done. */
async function insertOnce(table: KeyedTable, requestId: string | null, insert: () => Promise<unknown>): Promise<'inserted' | 'already'> {
  try {
    await insert();
    return 'inserted';
  } catch (error) {
    if (await alreadyDone(table, requestId)) return 'already';
    throw error;
  }
}

const AGAIN = ' (already done for this request; nothing added)';

async function createVendor(input: ActionInput, requestId: string | null): Promise<string> {
  const summary = `Vendor ${input.name} created (${input.category}, ${input.country}, data access: ${input.data_access_level})`;
  if (await alreadyDone('vendors', requestId)) return summary + AGAIN;
  const existing = await sql.prepare('SELECT id FROM vendors WHERE LOWER(name) = LOWER(?)').bindParams(input.name).execute();
  if (existing.rows.length > 0) throw new Error(`vendor "${input.name}" already exists`);
  const done = await insertOnce('vendors', requestId, () => sql
    .prepare('INSERT INTO vendors (name, category, country, contact, data_access_level, created_at, request_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .bindParams(input.name, input.category, input.country, input.contact, input.data_access_level, new Date().toISOString(), requestId)
    .execute());
  return done === 'already' ? summary + AGAIN : summary;
}

async function approveSpend(input: ActionInput, requestId: string | null): Promise<string> {
  const vendor = await findVendor(String(input.vendor));
  const summary = `Spend of ${formatInr(Number(input.amount_inr))} approved for ${vendor.name} (${input.purpose})`;
  if (await alreadyDone('spends', requestId)) return summary + AGAIN;
  const done = await insertOnce('spends', requestId, () => sql
    .prepare('INSERT INTO spends (vendor, amount_inr, purpose, created_at, request_id) VALUES (?, ?, ?, ?, ?)')
    .bindParams(vendor.name, input.amount_inr, input.purpose, new Date().toISOString(), requestId)
    .execute());
  return done === 'already' ? summary + AGAIN : summary;
}

async function grantSystemAccess(input: ActionInput, requestId: string | null): Promise<string> {
  const vendor = await findVendor(String(input.vendor));
  const summary = `${vendor.name} granted ${input.access_level} access to ${input.system}`;
  if (await alreadyDone('access_grants', requestId)) return summary + AGAIN;
  const done = await insertOnce('access_grants', requestId, () => sql
    .prepare('INSERT INTO access_grants (vendor, system_name, access_level, created_at, request_id) VALUES (?, ?, ?, ?, ?)')
    .bindParams(vendor.name, input.system, input.access_level, new Date().toISOString(), requestId)
    .execute());
  return done === 'already' ? summary + AGAIN : summary;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function publishVendorPage(input: ActionInput): Promise<string> {
  const vendor = await findVendor(String(input.vendor));
  const spends = await sql
    .prepare<{ amount_inr: number; purpose: string; created_at: string }>('SELECT amount_inr, purpose, created_at FROM spends WHERE vendor = ? ORDER BY id')
    .bindParams(vendor.name)
    .execute();
  const grants = await sql
    .prepare<{ system_name: string; access_level: string; created_at: string }>('SELECT system_name, access_level, created_at FROM access_grants WHERE vendor = ? ORDER BY id')
    .bindParams(vendor.name)
    .execute();

  const e = escapeHtml;
  const spendRows = spends.rows.map((s) => `<tr><td>${formatInr(Number(s.amount_inr))}</td><td>${e(s.purpose)}</td><td>${s.created_at.slice(0, 10)}</td></tr>`).join('');
  const grantRows = grants.rows.map((g) => `<tr><td>${e(g.system_name)}</td><td>${e(g.access_level)}</td><td>${g.created_at.slice(0, 10)}</td></tr>`).join('');
  const body = `
<p>Vendor summary published by ArbiterOS. Every change listed here went through the agent policy and is in the audit ledger.</p>
<table><tbody>
<tr><th>Name</th><td>${e(vendor.name)}</td></tr>
<tr><th>Category</th><td>${e(vendor.category)}</td></tr>
<tr><th>Country</th><td>${e(vendor.country)}</td></tr>
<tr><th>Contact</th><td>${e(vendor.contact)}</td></tr>
<tr><th>Data access level</th><td>${e(vendor.data_access_level)}</td></tr>
</tbody></table>
<h2>Approved spend</h2>
${spendRows ? `<table><tbody><tr><th>Amount</th><th>Purpose</th><th>Date</th></tr>${spendRows}</tbody></table>` : '<p>None yet.</p>'}
<h2>System access</h2>
${grantRows ? `<table><tbody><tr><th>System</th><th>Access</th><th>Date</th></tr>${grantRows}</tbody></table>` : '<p>None yet.</p>'}`;

  // Vendor pages live in the same space as the policy page.
  const title = `Vendor: ${vendor.name}`;
  const existing = await findPageByTitle(title);
  const page = existing ? await updatePage(existing, body) : await createPage((await getPolicyPage()).spaceId, title, body);
  return `Confluence page "${title}" ${existing ? 'updated' : 'published'}${page.url ? `: ${page.url}` : ''}`;
}

export async function executeAction(action: ActionName, input: ActionInput, requestId?: string): Promise<string> {
  await ensureSchema();
  const key = requestId ?? null;
  switch (action) {
    case 'create_vendor':
      return createVendor(input, key);
    case 'approve_spend':
      return approveSpend(input, key);
    case 'grant_system_access':
      return grantSystemAccess(input, key);
    case 'publish_vendor_page':
      return publishVendorPage(input);
  }
}
