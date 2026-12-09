// Turns the rows of the Confluence policy table into rules.
// Plain deterministic code: no LLM ever decides policy.
//
// Table columns:  Action | Condition | Risk | Approver
// Condition grammar (one condition per row):
//   field op value        e.g. amount_inr > 100000
//   always                matches every call of that action
//   (anything) on a "*" row = the catch-all used when no other rule matches
// Operators: >  >=  <  <=  =  !=

export type Risk = 'LOW' | 'HIGH' | 'BLOCK';
export type Operator = '>' | '>=' | '<' | '<=' | '=' | '!=';

export interface Condition {
  field: string;
  op: Operator;
  value: string;
}

export interface PolicyRule {
  row: number; // 1-based row number in the table (header not counted)
  action: string; // an action name, or "*" for the catch-all
  condition: Condition | 'always' | 'catch-all';
  text: string; // the original row, for showing "which rule matched"
  risk: Risk;
  approver: string | null;
}

export interface PolicyError {
  row: number;
  action: string | null; // which action the bad row was about (if we could tell)
  text: string;
  reason: string;
}

export interface Policy {
  rules: PolicyRule[];
  errors: PolicyError[];
  // Set on the live policy: which published version it is (see lifecycle.ts). Absent on a draft.
  version?: number;
  hash?: string;
}

const RISKS: Risk[] = ['LOW', 'HIGH', 'BLOCK'];
// Longer operators first, so ">=" is not read as ">".
const CONDITION_PATTERN = /^([a-z_][a-z0-9_]*)\s*(>=|<=|!=|>|<|=)\s*(.+)$/i;

export function parseCondition(text: string): Condition | 'always' | null {
  const trimmed = text.trim();
  if (trimmed.toLowerCase() === 'always') return 'always';
  const match = CONDITION_PATTERN.exec(trimmed);
  if (!match) return null;
  const value = match[3].trim().replace(/^["']|["']$/g, ''); // allow "quoted" values
  // A value starting with an operator means a typo like "amount_inr >> 5". Reject it rather than
  // keep a rule that silently never matches.
  if (value === '' || /^[<>=!]/.test(value)) return null;
  return { field: match[1].toLowerCase(), op: match[2] as Operator, value };
}

/**
 * @param rows table rows without the header, each row = [action, condition, risk, approver]
 * @param knownActions action names the app really has; anything else is reported as a typo
 */
export function parsePolicy(rows: string[][], knownActions: string[]): Policy {
  const rules: PolicyRule[] = [];
  const errors: PolicyError[] = [];

  rows.forEach((cells, index) => {
    const row = index + 1;
    const text = cells.map((c) => c.trim()).join(' | ');
    const fail = (reason: string, action: string | null = null) => errors.push({ row, action, text, reason });

    // Skip fully empty rows (people often leave one at the end of a table).
    if (cells.every((c) => c.trim() === '')) return;
    if (cells.length < 4) return fail('expected 4 columns: Action | Condition | Risk | Approver');

    const action = cells[0].trim();
    const conditionText = cells[1].trim();
    const risk = cells[2].trim().toUpperCase() as Risk;
    const approverText = cells[3].trim();
    const approver = approverText === '' || approverText === '-' ? null : approverText;

    if (action !== '*' && !knownActions.includes(action)) {
      return fail(`unknown action "${action}"`);
    }
    if (!RISKS.includes(risk)) {
      return fail(`risk must be LOW, HIGH or BLOCK, got "${cells[2].trim()}"`, action);
    }
    if (risk === 'HIGH' && approver === null) {
      return fail('a HIGH rule needs an approver role', action);
    }

    if (action === '*') {
      rules.push({ row, action, condition: 'catch-all', text, risk, approver });
      return;
    }

    const condition = parseCondition(conditionText);
    if (condition === null) {
      return fail(`cannot read condition "${conditionText}" (expected: field op value)`, action);
    }
    rules.push({ row, action, condition, text, risk, approver });
  });

  return { rules, errors };
}
