// Quarantined agents in Forge SQL (the rules are in policy/behaviour.ts).
// One row per identity (platform + account): its latest quarantine. Released rows are kept, so the
// admin page can show who released what, and denials before the release don't count again.

import { sql, UpdateQueryResponse } from '@forge/sql';
import { Quarantine } from '../policy/behaviour';
import { ensureSchema } from './schema';

interface QuarantineRow {
  identity: string;
  agent: string;
  reason: string;
  started_at: string;
  released_at: string | null;
  released_by: string | null;
}

export interface QuarantineView extends Quarantine {
  releasedBy: string | null;
}

const toView = (row: QuarantineRow): QuarantineView => ({
  identity: row.identity, agent: row.agent, reason: row.reason, startedAt: row.started_at,
  releasedAt: row.released_at ?? null, releasedBy: row.released_by ?? null,
});

export async function latestQuarantine(identity: string): Promise<Quarantine | null> {
  await ensureSchema();
  const result = await sql.prepare<QuarantineRow>('SELECT * FROM quarantine WHERE identity = ?').bindParams(identity).execute();
  return result.rows[0] ? toView(result.rows[0]) : null;
}

/** Starts (or restarts, after a release) a quarantine. */
export async function startQuarantine(entry: Omit<Quarantine, 'releasedAt'>): Promise<void> {
  await ensureSchema();
  await sql
    .prepare(
      `INSERT INTO quarantine (identity, agent, reason, started_at, released_at, released_by) VALUES (?, ?, ?, ?, NULL, NULL)
       ON DUPLICATE KEY UPDATE agent = VALUES(agent), reason = VALUES(reason), started_at = VALUES(started_at),
         released_at = NULL, released_by = NULL`
    )
    .bindParams(entry.identity, entry.agent.slice(0, 300), entry.reason, entry.startedAt)
    .execute();
}

/** Releases a quarantine that is in force. Returns false if there was none (or it was already released). */
export async function releaseQuarantine(identity: string, releasedBy: string, at: Date): Promise<boolean> {
  await ensureSchema();
  const update = await sql
    .prepare<UpdateQueryResponse>('UPDATE quarantine SET released_at = ?, released_by = ? WHERE identity = ? AND released_at IS NULL')
    .bindParams(at.toISOString(), releasedBy, identity)
    .execute();
  return update.rows.affectedRows === 1;
}

export async function listQuarantine(): Promise<QuarantineView[]> {
  await ensureSchema();
  const result = await sql.prepare<QuarantineRow>('SELECT * FROM quarantine ORDER BY started_at DESC LIMIT 50').execute();
  return result.rows.map(toView);
}
