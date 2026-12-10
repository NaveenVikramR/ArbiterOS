// Pending approval requests in Forge SQL.
// The key idea is claim(): one UPDATE that only succeeds while the row is still 'pending'.

import { sql, UpdateQueryResponse } from '@forge/sql';
import { ActionName } from '../actions/definitions';
import { ensureSchema } from '../db/schema';
import { ApprovalRequest } from '../governed';
import { PendingRequest } from './flow';

interface PendingRow {
  jira_key: string;
  action: string;
  input_json: string;
  ledger_input: string;
  caller_json: string;
  matched_rule: string;
  approver_role: string;
  request_id: string | null;
  request_hash: string | null;
}

export async function savePending(jiraKey: string, request: ApprovalRequest, approverRole: string, hash: string): Promise<void> {
  await ensureSchema();
  await sql
    .prepare(
      `INSERT INTO pending_actions (jira_key, action, input_json, ledger_input, caller_json, matched_rule, approver_role,
         request_id, request_hash, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
    )
    .bindParams(
      jiraKey, request.action, JSON.stringify(request.input), request.inputJson, JSON.stringify(request.caller),
      request.decision.matchedRule, approverRole, request.requestId, hash, new Date().toISOString()
    )
    .execute();
}

export async function claim(jiraKey: string): Promise<PendingRequest | null> {
  await ensureSchema();
  const update = await sql
    .prepare<UpdateQueryResponse>(`UPDATE pending_actions SET status = 'processing' WHERE jira_key = ? AND status = 'pending'`)
    .bindParams(jiraKey)
    .execute();
  if (update.rows.affectedRows !== 1) return null; // someone else already claimed it, or it never existed

  const result = await sql.prepare<PendingRow>('SELECT * FROM pending_actions WHERE jira_key = ?').bindParams(jiraKey).execute();
  const row = result.rows[0];
  return {
    jiraKey: row.jira_key,
    action: row.action as ActionName,
    input: JSON.parse(row.input_json),
    inputJson: row.ledger_input,
    caller: JSON.parse(row.caller_json),
    matchedRule: row.matched_rule,
    approverRole: row.approver_role,
    requestId: row.request_id ?? null,
    requestHash: row.request_hash ?? null,
  };
}

/** Puts a claimed request back to 'pending', so someone else can still decide it. */
export async function unclaim(jiraKey: string): Promise<void> {
  await sql.prepare(`UPDATE pending_actions SET status = 'pending' WHERE jira_key = ? AND status = 'processing'`).bindParams(jiraKey).execute();
}

export async function finish(jiraKey: string, status: 'done' | 'rejected' | 'failed', result: string): Promise<void> {
  await sql
    .prepare('UPDATE pending_actions SET status = ?, result = ?, finished_at = ? WHERE jira_key = ?')
    .bindParams(status, result, new Date().toISOString(), jiraKey)
    .execute();
}

export interface PendingSummary {
  jiraKey: string;
  action: string;
  approverRole: string;
  status: string;
  createdAt: string;
}

export async function listPending(): Promise<PendingSummary[]> {
  await ensureSchema();
  const result = await sql
    .prepare<{ jira_key: string; action: string; approver_role: string; status: string; created_at: string }>(
      `SELECT jira_key, action, approver_role, status, created_at FROM pending_actions WHERE status = 'pending' ORDER BY created_at DESC`
    )
    .execute();
  return result.rows.map((r) => ({ jiraKey: r.jira_key, action: r.action, approverRole: r.approver_role, status: r.status, createdAt: r.created_at }));
}
