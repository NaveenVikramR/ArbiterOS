// Forge SQL tables for the policy lifecycle: published versions, publish requests and shadow mode.

import { sql, UpdateQueryResponse } from '@forge/sql';
import { PolicyVersion } from '../policy/lifecycle';
import { insertOnce } from './insertOnce';
import { ensureSchema } from './schema';

// Inserts whose key may already exist go through insertOnce (see db/insertOnce.ts for why).

// --- Published versions ---

interface VersionRow {
  version: number;
  rows_json: string;
  hash: string;
  published_at: string;
  requested_by: string;
  approved_by: string;
  jira_key: string;
  draft_version: number;
}

const toVersion = (row: VersionRow): PolicyVersion => ({
  version: Number(row.version),
  rows: JSON.parse(row.rows_json),
  hash: row.hash,
  publishedAt: row.published_at,
  requestedBy: row.requested_by,
  approvedBy: row.approved_by,
  jiraKey: row.jira_key,
  draftVersion: Number(row.draft_version),
});

export async function latestVersion(): Promise<PolicyVersion | null> {
  await ensureSchema();
  const result = await sql.prepare<VersionRow>('SELECT * FROM policy_versions ORDER BY version DESC LIMIT 1').execute();
  return result.rows[0] ? toVersion(result.rows[0]) : null;
}

export async function recentVersions(limit = 10): Promise<PolicyVersion[]> {
  await ensureSchema();
  // LIMIT can't be a bound parameter in Forge SQL, so it is written in as a checked whole number.
  const count = Math.max(1, Math.min(50, Math.floor(limit)));
  const result = await sql.prepare<VersionRow>(`SELECT * FROM policy_versions ORDER BY version DESC LIMIT ${count}`).execute();
  return result.rows.map(toVersion);
}

/**
 * Stores the next version. `version` is the primary key, so if two publishes race for the same number
 * the second one is rejected and retries with the next number. Returns the stored version.
 */
export async function insertVersion(entry: Omit<PolicyVersion, 'version'>): Promise<PolicyVersion> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const version = ((await latestVersion())?.version ?? 0) + 1;
    const insert = await insertOnce(
      () => sql
        .prepare(
          `INSERT INTO policy_versions (version, rows_json, hash, published_at, requested_by, approved_by, jira_key, draft_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bindParams(version, JSON.stringify(entry.rows), entry.hash, entry.publishedAt, entry.requestedBy, entry.approvedBy, entry.jiraKey, entry.draftVersion)
        .execute(),
      async () => (await sql.prepare('SELECT version FROM policy_versions WHERE version = ?').bindParams(version).execute()).rows.length > 0
    );
    if (insert === 'inserted') return { ...entry, version };
  }
  throw new Error('could not store the policy version: three other publishes took the next number first');
}

// --- Publish requests ---

export interface PublishRequest {
  jiraKey: string;
  rows: string[][];
  contentHash: string;
  draftVersion: number;
  requestedById: string;
  requestedByName: string;
  editors: string[]; // account IDs of everyone who edited the draft since the last publish
  dryRun: string;
  status: string; // pending | processing | published | rejected | failed
  createdAt: string;
}

interface PublishRow {
  jira_key: string;
  rows_json: string;
  content_hash: string;
  draft_version: number;
  requested_by_id: string;
  requested_by_name: string;
  editors_json: string;
  dry_run: string;
  status: string;
  created_at: string;
}

const toPublish = (row: PublishRow): PublishRequest => ({
  jiraKey: row.jira_key,
  rows: JSON.parse(row.rows_json),
  contentHash: row.content_hash,
  draftVersion: Number(row.draft_version),
  requestedById: row.requested_by_id,
  requestedByName: row.requested_by_name,
  editors: JSON.parse(row.editors_json),
  dryRun: row.dry_run,
  status: row.status,
  createdAt: row.created_at,
});

export async function savePublishRequest(request: Omit<PublishRequest, 'status' | 'createdAt'>): Promise<void> {
  await ensureSchema();
  await sql
    .prepare(
      `INSERT INTO policy_publishes (jira_key, rows_json, content_hash, draft_version, requested_by_id, requested_by_name,
         editors_json, dry_run, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
    .bindParams(
      request.jiraKey, JSON.stringify(request.rows), request.contentHash, request.draftVersion, request.requestedById,
      request.requestedByName, JSON.stringify(request.editors), request.dryRun, new Date().toISOString()
    )
    .execute();
}

export async function getPublishRequest(jiraKey: string): Promise<PublishRequest | null> {
  await ensureSchema();
  const result = await sql.prepare<PublishRow>('SELECT * FROM policy_publishes WHERE jira_key = ?').bindParams(jiraKey).execute();
  return result.rows[0] ? toPublish(result.rows[0]) : null;
}

export async function pendingPublish(): Promise<PublishRequest | null> {
  await ensureSchema();
  const result = await sql
    .prepare<PublishRow>(`SELECT * FROM policy_publishes WHERE status IN ('pending', 'processing') ORDER BY created_at DESC LIMIT 1`)
    .execute();
  return result.rows[0] ? toPublish(result.rows[0]) : null;
}

/** Same pattern as approvals/pending.ts claim(): only the call that moves it out of 'pending' goes on. */
export async function claimPublish(jiraKey: string): Promise<boolean> {
  const update = await sql
    .prepare<UpdateQueryResponse>(`UPDATE policy_publishes SET status = 'processing' WHERE jira_key = ? AND status = 'pending'`)
    .bindParams(jiraKey)
    .execute();
  return update.rows.affectedRows === 1;
}

export async function finishPublish(jiraKey: string, status: 'published' | 'rejected' | 'failed'): Promise<void> {
  await sql.prepare('UPDATE policy_publishes SET status = ? WHERE jira_key = ?').bindParams(status, jiraKey).execute();
}

// --- Shadow mode ---

export interface ShadowRow {
  rows: string[][];
  hash: string;
  startedAt: number;
  endsAt: number;
  startedBy: string;
}

export async function getShadow(): Promise<ShadowRow | null> {
  await ensureSchema();
  const result = await sql
    .prepare<{ rows_json: string; hash: string; started_at: number; ends_at: number; started_by: string }>('SELECT * FROM policy_shadow WHERE id = 1')
    .execute();
  const row = result.rows[0];
  return row
    ? { rows: JSON.parse(row.rows_json), hash: row.hash, startedAt: Number(row.started_at), endsAt: Number(row.ends_at), startedBy: row.started_by }
    : null;
}

export async function setShadow(shadow: ShadowRow): Promise<void> {
  await ensureSchema();
  await sql.prepare('DELETE FROM policy_shadow WHERE id = 1').execute();
  await sql
    .prepare('INSERT INTO policy_shadow (id, rows_json, hash, started_at, ends_at, started_by) VALUES (1, ?, ?, ?, ?, ?)')
    .bindParams(JSON.stringify(shadow.rows), shadow.hash, shadow.startedAt, shadow.endsAt, shadow.startedBy)
    .execute();
}

export async function clearShadow(): Promise<void> {
  await ensureSchema();
  await sql.prepare('DELETE FROM policy_shadow WHERE id = 1').execute();
}
