// The outbox table behind execution.ts, plus the idempotency table behind idempotency_key.

import { sql, UpdateQueryResponse } from '@forge/sql';
import { ActionName } from '../actions/definitions';
import { Execution, STUCK_AFTER_MS } from '../execution';
import { GovernedResult, IdempotencyStore } from '../governed';
import { insertOnce } from './insertOnce';
import { ensureSchema } from './schema';

// Inserts whose key may already exist go through insertOnce (see db/insertOnce.ts for why).

interface ExecutionRow {
  request_id: string;
  action: string;
  input_json: string;
  entry_json: string;
  success_decision: string;
  failure_decision: string;
  started_at: number;
}

/** Writes the intent. Returns false if this request already has one (it ran, or is running). */
export async function startExecution(execution: Execution): Promise<boolean> {
  await ensureSchema();
  const result = await insertOnce(
    () => sql
      .prepare(
        `INSERT INTO executions (request_id, action, input_json, entry_json, success_decision, failure_decision, status, started_at)
         VALUES (?, ?, ?, ?, ?, ?, 'executing', ?)`
      )
      .bindParams(
        execution.requestId, execution.action, JSON.stringify(execution.input), JSON.stringify(execution.entry),
        execution.successDecision, execution.failureDecision, Date.now()
      )
      .execute(),
    async () => (await sql.prepare('SELECT request_id FROM executions WHERE request_id = ?').bindParams(execution.requestId).execute()).rows.length > 0
  );
  return result === 'inserted';
}

export async function finishExecution(requestId: string, seq: number): Promise<void> {
  await sql.prepare(`UPDATE executions SET status = 'done', ledger_seq = ? WHERE request_id = ?`).bindParams(seq, requestId).execute();
}

export async function stuckExecutions(startedBefore: Date): Promise<Execution[]> {
  await ensureSchema();
  const result = await sql
    .prepare<ExecutionRow>(`SELECT * FROM executions WHERE status = 'executing' AND started_at < ? ORDER BY started_at LIMIT 20`)
    .bindParams(startedBefore.getTime())
    .execute();
  return result.rows.map((row) => ({
    requestId: row.request_id,
    action: row.action as ActionName,
    input: JSON.parse(row.input_json),
    entry: JSON.parse(row.entry_json),
    successDecision: row.success_decision as Execution['successDecision'],
    failureDecision: row.failure_decision as Execution['failureDecision'],
    startedAt: Number(row.started_at),
  }));
}

/**
 * Same idea as claim() for approvals: one conditional UPDATE. Moving started_at forward only works for
 * the run that still sees the old value, so two recovery runs can't both take the same execution. If this
 * run then crashes too, the execution is "stuck" again two minutes later and the next run retries it.
 */
export async function claimForRecovery(execution: Execution): Promise<boolean> {
  const update = await sql
    .prepare<UpdateQueryResponse>(`UPDATE executions SET started_at = ? WHERE request_id = ? AND status = 'executing' AND started_at = ?`)
    .bindParams(Date.now(), execution.requestId, execution.startedAt ?? -1)
    .execute();
  return update.rows.affectedRows === 1;
}

/**
 * The ledger record already written for this run, if any. Every record's input carries "request_id", and
 * the input is canonical JSON, so the exact text `"request_id":"<id>"` finds it. The pending_approval
 * record of the same request carries the ID too, so it is left out.
 */
export async function ledgerRecordFor(requestId: string): Promise<number | null> {
  const result = await sql
    .prepare<{ seq: number }>(`SELECT seq FROM ledger WHERE input LIKE ? AND decision <> 'pending_approval' ORDER BY seq LIMIT 1`)
    .bindParams(`%"request_id":${JSON.stringify(requestId)}%`)
    .execute();
  return result.rows[0] ? Number(result.rows[0].seq) : null;
}

// --- idempotency_key ---

export const idempotency: IdempotencyStore = {
  async begin(requestId) {
    await ensureSchema();
    const insert = await insertOnce(
      () => sql.prepare('INSERT INTO idempotency (request_id, result_json, created_at) VALUES (?, NULL, ?)').bindParams(requestId, Date.now()).execute(),
      async () => (await sql.prepare('SELECT request_id FROM idempotency WHERE request_id = ?').bindParams(requestId).execute()).rows.length > 0
    );
    if (insert === 'inserted') return { state: 'new' };
    const result = await sql
      .prepare<{ result_json: string | null; created_at: number }>('SELECT result_json, created_at FROM idempotency WHERE request_id = ?')
      .bindParams(requestId)
      .execute();
    const row = result.rows[0];
    if (row?.result_json) return { state: 'done', result: JSON.parse(row.result_json) };

    // No result yet. Normally the first call is still running. But if it started long ago and never
    // reached the action (no intent in the outbox), it died before doing anything: this call takes over.
    // If it did reach the action, the recovery job finishes it and saves the result.
    const startedAt = Number(row?.created_at ?? Date.now());
    if (Date.now() - startedAt < STUCK_AFTER_MS) return { state: 'busy' };
    const intent = await sql.prepare('SELECT request_id FROM executions WHERE request_id = ?').bindParams(requestId).execute();
    if (intent.rows.length > 0) return { state: 'busy' };
    const takeover = await sql
      .prepare<UpdateQueryResponse>('UPDATE idempotency SET created_at = ? WHERE request_id = ? AND created_at = ? AND result_json IS NULL')
      .bindParams(Date.now(), requestId, startedAt)
      .execute();
    return takeover.rows.affectedRows === 1 ? { state: 'new' } : { state: 'busy' };
  },
  async save(requestId, result) {
    await saveKeyedResult(requestId, result);
  },
};

/** Saves the result for a keyed call. Does nothing for a request made without a key (no row to update). */
export async function saveKeyedResult(requestId: string, result: GovernedResult): Promise<void> {
  await sql
    .prepare<UpdateQueryResponse>('UPDATE idempotency SET result_json = ? WHERE request_id = ?')
    .bindParams(JSON.stringify(result), requestId)
    .execute();
}
