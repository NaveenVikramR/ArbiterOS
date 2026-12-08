// What each action actually does once it is allowed (LOW, or later after approval).
// "Executing" is deliberately simple: rows in Forge SQL, plus a Confluence page for publish_vendor_page.

import { sql } from '@forge/sql';
import { ensureSchema } from '../db/schema';
import { createPage, findPageByTitle, updatePage } from '../confluence';
import { getPolicyPage } from '../policy/source';
import { ActionInput, ActionName } from './definitions';

export function formatInr(amount: number): string {
  return `₹${amount.toLocaleString('en-IN')}`; // 240000 -> ₹2,40,000
}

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

async function createVendor(input: ActionInput): Promise<string> {
  const existing = await sql.prepare('SELECT id FROM vendors WHERE LOWER(name) = LOWER(?)').bindParams(input.name).execute();
  if (existing.rows.length > 0) throw new Error(`vendor "${input.name}" already exists`);
  await sql
    .prepare('INSERT INTO vendors (name, category, country, contact, data_access_level, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bindParams(input.name, input.category, input.country, input.contact, input.data_access_level, new Date().toISOString())
    .execute();
  return `Vendor ${input.name} created (${input.category}, ${input.country}, data access: ${input.data_access_level})`;
}

async function approveSpend(input: ActionInput): Promise<string> {
  const vendor = await findVendor(String(input.vendor));
  await sql
    .prepare('INSERT INTO spends (vendor, amount_inr, purpose, created_at) VALUES (?, ?, ?, ?)')
    .bindParams(vendor.name, input.amount_inr, input.purpose, new Date().toISOString())
    .execute();
  return `Spend of ${formatInr(Number(input.amount_inr))} approved for ${vendor.name} (${input.purpose})`;
}

async function grantSystemAccess(input: ActionInput): Promise<string> {
  const vendor = await findVendor(String(input.vendor));
  await sql
    .prepare('INSERT INTO access_grants (vendor, system_name, access_level, created_at) VALUES (?, ?, ?, ?)')
    .bindParams(vendor.name, input.system, input.access_level, new Date().toISOString())
    .execute();
  return `${vendor.name} granted ${input.access_level} access to ${input.system}`;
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

export async function executeAction(action: ActionName, input: ActionInput): Promise<string> {
  await ensureSchema();
  switch (action) {
    case 'create_vendor':
      return createVendor(input);
    case 'approve_spend':
      return approveSpend(input);
    case 'grant_system_access':
      return grantSystemAccess(input);
    case 'publish_vendor_page':
      return publishVendorPage(input);
  }
}
