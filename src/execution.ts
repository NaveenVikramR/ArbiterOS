// Running an allowed action so that it happens exactly once and is always recorded (the "outbox" idea).
//
//   1. Write an intent: an `executions` row saying "request R is executing".
//   2. Run the action, keyed by R. Each executor stores R with a unique index, so running R again
//      changes nothing.
//   3. Write the ledger record.
//   4. Mark the intent done.
//
// If the function crashes between 1 and 4, the intent stays "executing". The recovery job (every five
// minutes) finds it, runs the action again (safe, because of step 2), writes the ledger record if it is
// missing, and marks the intent done. So a crash can delay a record, but cannot lose it or double the action.
//
// Used by the gate for LOW actions and by the approval trigger for approved ones. Plain logic: the
// database and Forge calls come in through `deps`.

import { ActionInput, ActionName } from './actions/definitions';
import type { GovernedResult, LedgerEntry } from './governed';

type Decision = LedgerEntry['decision'];

export interface Execution {
  requestId: string;
  action: ActionName;
  input: ActionInput;
  // The ledger record to write, apart from decision and outcome, which depend on how the run goes.
  entry: Omit<LedgerEntry, 'decision' | 'outcome'>;
  successDecision: Decision; // 'allowed' for LOW, 'approved' after approval
  failureDecision: Decision; // 'failed' for LOW, 'approved' (with the error as outcome) after approval
  startedAt?: number; // set when read back from the outbox, for the recovery job's claim
}

export interface ExecutionDeps {
  execute(action: ActionName, input: ActionInput, requestId: string): Promise<string>;
  appendLedger(entry: LedgerEntry): Promise<{ seq: number }>;
  // The outbox. Optional, so tests of other parts can leave it out.
  startExecution?(execution: Execution): Promise<boolean>; // false: this request already has an execution
  finishExecution?(requestId: string, seq: number): Promise<void>;
}

export interface RunResult {
  ok: boolean; // did the action itself succeed?
  outcome: string; // the summary, or the error
  seq: number; // ledger record
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runAndRecord(deps: ExecutionDeps, execution: Execution): Promise<RunResult> {
  const { requestId, action, input, entry } = execution;

  // 1. Intent. If it cannot be written, do not run: an action without an intent could be lost in a crash.
  let ok: boolean;
  let outcome: string;
  try {
    const started = deps.startExecution ? await deps.startExecution(execution) : true;
    if (!started) throw new Error(`request ${requestId} has already been executed`);
    // 2. Run it.
    try {
      outcome = await deps.execute(action, input, requestId);
      ok = true;
    } catch (error) {
      outcome = `execution failed: ${errorText(error)}`;
      ok = false;
    }
  } catch (error) {
    outcome = `not executed: ${errorText(error)}`;
    const { seq } = await deps.appendLedger({ ...entry, decision: execution.failureDecision, outcome });
    return { ok: false, outcome, seq };
  }

  // 3. Record it.
  const { seq } = await deps.appendLedger({ ...entry, decision: ok ? execution.successDecision : execution.failureDecision, outcome });

  // 4. Done. If this fails, the recovery job finds the ledger record and marks it done itself.
  if (deps.finishExecution) {
    await deps.finishExecution(requestId, seq).catch((error) => console.log('finishExecution failed', errorText(error)));
  }
  return { ok, outcome, seq };
}

// --- Recovery ---

export const STUCK_AFTER_MS = 2 * 60 * 1000; // a Forge function cannot run this long, so its run has ended

export interface RecoveryDeps {
  stuckExecutions(startedBefore: Date): Promise<Execution[]>;
  // Takes one stuck execution for this run only (Forge can occasionally fire a scheduled trigger twice).
  claimForRecovery(execution: Execution): Promise<boolean>;
  ledgerRecordFor(requestId: string): Promise<number | null>; // the record already written for this run, if any
  execute(action: ActionName, input: ActionInput, requestId: string): Promise<string>;
  appendLedger(entry: LedgerEntry): Promise<{ seq: number }>;
  finishExecution(requestId: string, seq: number): Promise<void>;
  // So that an MCP client retrying with the same idempotency_key gets the result.
  saveKeyedResult?(requestId: string, result: GovernedResult): Promise<void>;
}

/** Finishes every execution left half-done by a crash. Returns one line per execution, for the log. */
export async function recoverExecutions(deps: RecoveryDeps, now: Date): Promise<string[]> {
  const log: string[] = [];
  for (const execution of await deps.stuckExecutions(new Date(now.getTime() - STUCK_AFTER_MS))) {
    const { requestId, action, input, entry } = execution;
    try {
      if (!(await deps.claimForRecovery(execution))) continue; // another recovery run has it
      // The crash came after the ledger write: only the "done" mark is missing.
      const existing = await deps.ledgerRecordFor(requestId);
      if (existing !== null) {
        await deps.finishExecution(requestId, existing);
        log.push(`${requestId}: already recorded as #${existing}, marked done`);
        continue;
      }
      // Otherwise run it again. If it had already run, the request ID makes this a no-op.
      let ok = true;
      let outcome: string;
      try {
        outcome = await deps.execute(action, input, requestId);
      } catch (error) {
        ok = false;
        outcome = `execution failed: ${errorText(error)}`;
      }
      outcome = `${outcome} (recorded by the recovery job after an interrupted run)`;
      const decision = ok ? execution.successDecision : execution.failureDecision;
      const { seq } = await deps.appendLedger({ ...entry, decision, outcome });
      await deps.finishExecution(requestId, seq);
      if (deps.saveKeyedResult && execution.successDecision === 'allowed') {
        const result: GovernedResult = ok
          ? { status: 'done', summary: outcome, ledgerRecord: seq, matchedRule: entry.matched_rule }
          : { status: 'failed', error: outcome, ledgerRecord: seq };
        await deps.saveKeyedResult(requestId, result);
      }
      log.push(`${requestId}: recovered, ledger record #${seq}`);
    } catch (error) {
      log.push(`${requestId}: recovery failed, will retry: ${errorText(error)}`);
    }
  }
  return log;
}
