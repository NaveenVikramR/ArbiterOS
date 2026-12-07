// Decides LOW / HIGH / BLOCK for one call, using the parsed policy.
//
// Order of checks (first one that applies wins):
//   1. The action has a broken row in the table      -> HIGH (fail safe)
//   2. First rule for this action whose condition matches
//   3. The "*" catch-all row
//   4. No catch-all row at all                        -> HIGH (built-in fail safe)

import { Condition, Policy, PolicyRule, Risk } from './parser';

export const FAILSAFE_APPROVER = 'ops-lead';

export interface Decision {
  risk: Risk;
  approver: string | null;
  matchedRule: string; // human-readable, stored in the ledger and shown in Jira
}

export function conditionMatches(condition: Condition, input: Record<string, unknown>): boolean {
  const raw = input[condition.field];
  if (raw === undefined || raw === null) return false;

  const actualText = String(raw).trim();
  const actualNumber = Number(actualText);
  const expectedNumber = Number(condition.value);
  const bothNumbers =
    actualText !== '' && Number.isFinite(actualNumber) && Number.isFinite(expectedNumber);

  switch (condition.op) {
    case '>':
      return bothNumbers && actualNumber > expectedNumber;
    case '>=':
      return bothNumbers && actualNumber >= expectedNumber;
    case '<':
      return bothNumbers && actualNumber < expectedNumber;
    case '<=':
      return bothNumbers && actualNumber <= expectedNumber;
    case '=':
      return bothNumbers
        ? actualNumber === expectedNumber
        : actualText.toLowerCase() === condition.value.toLowerCase();
    case '!=':
      return bothNumbers
        ? actualNumber !== expectedNumber
        : actualText.toLowerCase() !== condition.value.toLowerCase();
  }
}

function ruleLabel(rule: PolicyRule): string {
  return `row ${rule.row}: ${rule.text}`;
}

export function decide(policy: Policy, action: string, input: Record<string, unknown>): Decision {
  const catchAll = policy.rules.find((rule) => rule.action === '*');

  // 1. A broken row about this action means we cannot trust the rules for it.
  const brokenRow = policy.errors.find((error) => error.action === action);
  if (brokenRow) {
    return {
      risk: 'HIGH',
      approver: catchAll?.approver ?? FAILSAFE_APPROVER,
      matchedRule: `policy error on row ${brokenRow.row} (${brokenRow.reason}), so treated as HIGH`,
    };
  }

  // 2. First matching rule for this action, top to bottom.
  for (const rule of policy.rules) {
    if (rule.action !== action) continue;
    if (rule.condition === 'always' || (rule.condition !== 'catch-all' && conditionMatches(rule.condition, input))) {
      return { risk: rule.risk, approver: rule.approver, matchedRule: ruleLabel(rule) };
    }
  }

  // 3. The catch-all row from the table.
  if (catchAll) {
    return { risk: catchAll.risk, approver: catchAll.approver, matchedRule: ruleLabel(catchAll) };
  }

  // 4. Nobody wrote a catch-all: still fail safe.
  return { risk: 'HIGH', approver: FAILSAFE_APPROVER, matchedRule: 'no matching rule (built-in fail safe)' };
}
