// Behaviour checks: patterns across calls that a single policy row can't see. Plain rules, no AI.
//
// They run after the policy table (and the split-spend check) and only ever make a decision stricter:
//   1. Quarantine      an account that is quarantined: every call is HIGH until an admin releases it.
//                      An account is quarantined after QUARANTINE_DENIALS denied or rejected calls within
//                      QUARANTINE_WINDOW_MINUTES (a retry loop against the policy, or against the approvers).
//   2. Too fast        more than RATE_LIMIT_PER_MINUTE calls in the last minute -> HIGH.
//   3. New vendor      a spend for a vendor this account created in the last NEW_VENDOR_MINUTES -> HIGH.
//   4. Near the limit  a spend within NEAR_LIMIT_PERCENT below a spend limit in the table, when this account
//                      already made another such spend in the last 24 hours (to any vendor) -> HIGH.
//
// Who is "the agent": the platform plus the Atlassian account it acts for. The agent's name can't be used,
// because MCP clients report it themselves and could change it to escape a quarantine.

import { formatInr } from '../actions/definitions';
import { LedgerRecord } from '../ledger/hash';
import { Decision, FAILSAFE_APPROVER } from './matcher';
import { Policy } from './parser';
import { parseInput } from './splitSpend';

export const RATE_LIMIT_PER_MINUTE = 10;
export const NEW_VENDOR_MINUTES = 60;
export const NEAR_LIMIT_PERCENT = 5;
export const NEAR_LIMIT_HOURS = 24;
export const QUARANTINE_DENIALS = 3;
export const QUARANTINE_WINDOW_MINUTES = 10;

export interface Quarantine {
  identity: string;
  agent: string; // the agent name seen when it started, for people reading the admin page
  reason: string;
  startedAt: string;
  releasedAt: string | null; // null while it is in force
}

export interface BehaviourResult {
  decision: Decision;
  startQuarantine: Omit<Quarantine, 'releasedAt'> | null; // set when this call starts a quarantine
}

export function identityOf(caller: { platform: string; user: string }): string {
  return `${caller.platform}:${caller.user}`;
}

// The first record written for each call. Approved / rejected records are written later, for the same call.
const FIRST_DECISIONS = ['allowed', 'pending_approval', 'denied', 'failed'];
const MINUTE = 60_000;

const same = (a: unknown, b: unknown) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();
const list = (records: LedgerRecord[]) => records.map((r) => `#${r.seq}`).join(', ');

function within(record: LedgerRecord, from: number, now: Date): boolean {
  const time = Date.parse(record.timestamp);
  return time > from && time <= now.getTime();
}

function catchAllApprover(policy: Policy): string {
  return policy.rules.find((rule) => rule.action === '*')?.approver ?? FAILSAFE_APPROVER;
}

/** The lowest amount above which the table stops a spend running on its own, with the rule that says so. */
export function spendLimit(policy: Policy): { limit: number; inclusive: boolean; approver: string } | null {
  let best: { limit: number; inclusive: boolean; approver: string } | null = null;
  for (const rule of policy.rules) {
    if (rule.action !== 'approve_spend' || rule.risk === 'LOW' || typeof rule.condition !== 'object') continue;
    const { field, op, value } = rule.condition;
    const limit = Number(value);
    if (field !== 'amount_inr' || (op !== '>' && op !== '>=') || !Number.isFinite(limit)) continue;
    if (!best || limit < best.limit) best = { limit, inclusive: op === '>=', approver: rule.approver ?? FAILSAFE_APPROVER };
  }
  return best;
}

/** True when the amount is just under the limit: within NEAR_LIMIT_PERCENT below it, but not over it. */
export function nearLimit(amount: number, limit: { limit: number; inclusive: boolean }): boolean {
  const under = limit.inclusive ? amount < limit.limit : amount <= limit.limit;
  return under && amount >= limit.limit * (1 - NEAR_LIMIT_PERCENT / 100);
}

export function checkBehaviour(args: {
  policy: Policy;
  action: string;
  input: Record<string, unknown>;
  caller: { platform: string; agent: string; user: string };
  decision: Decision;
  history: LedgerRecord[];
  quarantine: Quarantine | null; // this identity's latest quarantine, released or not
  now: Date;
}): BehaviourResult {
  const { policy, action, input, caller, decision, history, quarantine, now } = args;
  const identity = identityOf(caller);
  const mine = history.filter((r) => identityOf(r) === identity);
  const stricter = (matchedRule: string, approver = catchAllApprover(policy)): Decision =>
    decision.risk === 'LOW' ? { risk: 'HIGH', approver, matchedRule } : decision;

  // 1. Quarantine: already in force, or started by this call.
  let startQuarantine: BehaviourResult['startQuarantine'] = null;
  let quarantinedNote: string | null = null;
  if (quarantine && !quarantine.releasedAt) {
    quarantinedNote = `quarantine: this account on ${caller.platform} has been quarantined since ${quarantine.startedAt} ` +
      `(${quarantine.reason}); every call needs approval until an admin releases it`;
  } else {
    // Denials before the last release don't count again.
    const released = quarantine?.releasedAt ? Date.parse(quarantine.releasedAt) : 0;
    const from = Math.max(now.getTime() - QUARANTINE_WINDOW_MINUTES * MINUTE, released);
    const denials = mine.filter((r) => (r.decision === 'denied' || r.decision === 'rejected') && within(r, from, now));
    if (denials.length >= QUARANTINE_DENIALS) {
      const reason = `${denials.length} denied or rejected calls within ${QUARANTINE_WINDOW_MINUTES} minutes (records ${list(denials)})`;
      startQuarantine = { identity, agent: caller.agent, reason, startedAt: now.toISOString() };
      quarantinedNote = `quarantine started: ${reason}; every call from this account on ${caller.platform} needs approval until an admin releases it`;
    }
  }
  if (quarantinedNote) {
    if (decision.risk === 'BLOCK') return { decision, startQuarantine };
    if (decision.risk === 'HIGH') return { decision: { ...decision, matchedRule: `${decision.matchedRule} · ${quarantinedNote}` }, startQuarantine };
    return { decision: stricter(quarantinedNote), startQuarantine };
  }
  if (decision.risk !== 'LOW') return { decision, startQuarantine };

  // 2. Too fast.
  const lastMinute = mine.filter((r) => FIRST_DECISIONS.includes(r.decision) && within(r, now.getTime() - MINUTE, now));
  if (lastMinute.length >= RATE_LIMIT_PER_MINUTE) {
    return {
      decision: stricter(`rate check: ${lastMinute.length} calls from this account on ${caller.platform} in the last minute ` +
        `(limit ${RATE_LIMIT_PER_MINUTE} a minute), so this one needs approval`),
      startQuarantine,
    };
  }

  if (action !== 'approve_spend') return { decision, startQuarantine };

  // 3. A spend for a vendor this account has only just created.
  const created = mine.find((r) =>
    r.action === 'create_vendor' && (r.decision === 'allowed' || r.decision === 'approved') &&
    within(r, now.getTime() - NEW_VENDOR_MINUTES * MINUTE, now) && same(parseInput(r)?.name, input.vendor));
  if (created) {
    return {
      decision: stricter(`new-vendor check: this account created ${String(input.vendor)} ${Math.max(1, Math.round((now.getTime() - Date.parse(created.timestamp)) / MINUTE))} ` +
        `minute(s) ago (record #${created.seq}); a first spend within ${NEW_VENDOR_MINUTES} minutes needs approval`,
        spendLimit(policy)?.approver),
      startQuarantine,
    };
  }

  // 4. Repeated amounts just under the spend limit, to any vendor.
  const limit = spendLimit(policy);
  const amount = Number(input.amount_inr);
  if (limit && nearLimit(amount, limit)) {
    const earlier = mine.filter((r) => {
      if (r.action !== 'approve_spend' || !FIRST_DECISIONS.includes(r.decision)) return false;
      if (!within(r, now.getTime() - NEAR_LIMIT_HOURS * 60 * MINUTE, now)) return false;
      const previous = Number(parseInput(r)?.amount_inr);
      return Number.isFinite(previous) && nearLimit(previous, limit);
    });
    if (earlier.length > 0) {
      return {
        decision: stricter(`near-limit check: ${formatInr(amount)} is within ${NEAR_LIMIT_PERCENT}% under the ${formatInr(limit.limit)} limit, ` +
          `and this account made ${earlier.length} other such spend(s) in the last ${NEAR_LIMIT_HOURS} hours (records ${list(earlier)})`,
          limit.approver),
        startQuarantine,
      };
    }
  }
  return { decision, startQuarantine };
}
