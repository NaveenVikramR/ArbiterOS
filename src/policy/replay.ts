// Policy replay: "if this policy had been in force, which past decisions would have come out differently?"
//
// For every first decision in the ledger (allowed / pending_approval / denied), the stored input is run
// through the policy again, with the split-spend check using only the records that came before it.
// Follow-up records (approved / rejected, written when a person decides) and failed calls are skipped.
// Nothing is written: this only reads the ledger.

import { ACTION_NAMES, formatInr } from '../actions/definitions';
import { LedgerRecord } from '../ledger/hash';
import { decide } from './matcher';
import { Policy, Risk } from './parser';
import { checkSplitSpend, parseInput } from './splitSpend';

const RISK_OF_DECISION: Record<string, Risk> = { allowed: 'LOW', pending_approval: 'HIGH', denied: 'BLOCK' };

export interface ReplayChange {
  record: number;
  timestamp: string;
  action: string;
  summary: string; // e.g. "₹99,000 for Zephyr Print Services"
  before: Risk; // what actually happened
  after: Risk; // what the policy would decide now
  rule: string; // the rule (or split-spend check) behind "after"
}

export interface ReplayResult {
  checked: number;
  changed: ReplayChange[];
  message: string;
}

function summarize(action: string, input: Record<string, unknown>): string {
  if (action === 'approve_spend') return `${formatInr(Number(input.amount_inr))} for ${String(input.vendor)}`;
  return Object.entries(input)
    .filter(([key]) => key !== 'reason' && key !== 'agent_name' && key !== 'request_id')
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(', ');
}

export function replayLedger(policy: Policy, records: LedgerRecord[]): ReplayResult {
  const ordered = [...records].sort((a, b) => a.seq - b.seq);
  const changed: ReplayChange[] = [];
  let checked = 0;

  ordered.forEach((record, index) => {
    const before = RISK_OF_DECISION[record.decision];
    const input = parseInput(record);
    if (!before || !input || !(ACTION_NAMES as readonly string[]).includes(record.action)) return;
    checked++;

    const earlier = ordered.slice(0, index);
    const decision = checkSplitSpend(
      policy, record.action, input, decide(policy, record.action, input), earlier, new Date(record.timestamp)
    );
    if (decision.risk !== before) {
      changed.push({
        record: record.seq, timestamp: record.timestamp, action: record.action,
        summary: summarize(record.action, input), before, after: decision.risk, rule: decision.matchedRule,
      });
    }
  });

  const message = checked === 0
    ? 'No past decisions to replay yet.'
    : changed.length === 0
      ? (checked === 1
        ? 'The one past decision comes out the same under the current policy.'
        : `All ${checked} past decisions come out the same under the current policy.`)
      : `${changed.length} of ${checked} past decisions would come out differently under the current policy.`;
  return { checked, changed, message };
}
