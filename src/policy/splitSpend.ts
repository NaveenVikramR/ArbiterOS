// Split-spend check: catches one large spend broken into several small ones.
//
// Example: the policy says spends over ₹1,00,000 need approval. An agent asks for three spends of
// ₹99,000 to the same vendor in an hour. Each one alone is LOW, but together they are ₹2,97,000.
//
// How it works, for an approve_spend that the policy marked LOW:
//   1. Add up this vendor's spends from the last 24 hours that ran WITHOUT a human approving them
//      (ledger decision "allowed"). Spends a person already approved are not counted again.
//   2. Run the combined amount through the same policy table.
//   3. If the combined amount is stricter (HIGH or BLOCK), use that decision instead.
// It only ever makes a decision stricter, and the limit still comes from the Confluence table.

import { formatInr } from '../actions/definitions';
import { LedgerRecord } from '../ledger/hash';
import { decide, Decision } from './matcher';
import { Policy, Risk } from './parser';

export const SPLIT_WINDOW_HOURS = 24;

const STRICTNESS: Record<Risk, number> = { LOW: 0, HIGH: 1, BLOCK: 2 };

export function parseInput(record: Pick<LedgerRecord, 'input'>): Record<string, unknown> | null {
  try {
    const value = JSON.parse(record.input);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function sameVendor(a: unknown, b: unknown): boolean {
  return String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
}

/** This vendor's spends that ran without approval in the window before `now`. */
export function recentAutoSpends(
  history: LedgerRecord[], vendor: unknown, now: Date
): { total: number; records: number[] } {
  const windowStart = now.getTime() - SPLIT_WINDOW_HOURS * 60 * 60 * 1000;
  let total = 0;
  const records: number[] = [];
  for (const record of history) {
    if (record.action !== 'approve_spend' || record.decision !== 'allowed') continue;
    const time = Date.parse(record.timestamp);
    if (!(time > windowStart && time <= now.getTime())) continue;
    const input = parseInput(record);
    const amount = Number(input?.amount_inr);
    if (!input || !sameVendor(input.vendor, vendor) || !Number.isFinite(amount)) continue;
    total += amount;
    records.push(record.seq);
  }
  return { total, records };
}

/** Returns the decision to use: the original one, or a stricter one if the 24-hour total crosses a limit. */
export function checkSplitSpend(
  policy: Policy, action: string, input: Record<string, unknown>, decision: Decision,
  history: LedgerRecord[], now: Date
): Decision {
  if (action !== 'approve_spend' || decision.risk !== 'LOW') return decision;
  const { total, records } = recentAutoSpends(history, input.vendor, now);
  if (records.length === 0) return decision;

  const amount = Number(input.amount_inr);
  const combined = total + amount;
  const combinedDecision = decide(policy, action, { ...input, amount_inr: combined });
  if (STRICTNESS[combinedDecision.risk] <= STRICTNESS[decision.risk]) return decision;

  const list = records.map((seq) => `#${seq}`).join(', ');
  return {
    risk: combinedDecision.risk,
    approver: combinedDecision.approver,
    matchedRule:
      `split-spend check: ${formatInr(total)} already spent with ${String(input.vendor)} in the last ` +
      `${SPLIT_WINDOW_HOURS} hours without approval (records ${list}) + ${formatInr(amount)} = ${formatInr(combined)}, ` +
      `which matches ${combinedDecision.matchedRule}`,
  };
}
