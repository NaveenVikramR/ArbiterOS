import { describe, expect, it } from 'vitest';
import { parseCondition, parsePolicy } from '../src/policy/parser';
import { decide, conditionMatches } from '../src/policy/matcher';
import { extractTableRows } from '../src/policy/table';
import { ACTION_NAMES } from '../src/actions/definitions';

const KNOWN = [...ACTION_NAMES];

// The sample policy from the handover.
const SAMPLE_ROWS = [
  ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
  ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
  ['grant_system_access', 'access_level = admin', 'HIGH', 'security-lead'],
  ['grant_system_access', 'access_level = read', 'LOW', '-'],
  ['create_vendor', 'data_access_level = sensitive', 'HIGH', 'legal-lead'],
  ['create_vendor', 'data_access_level != sensitive', 'LOW', '-'],
  ['publish_vendor_page', 'always', 'LOW', '-'],
  ['*', '(no matching rule)', 'HIGH', 'ops-lead'],
];

describe('parseCondition', () => {
  it('reads every operator, longest first', () => {
    expect(parseCondition('amount_inr >= 5')).toEqual({ field: 'amount_inr', op: '>=', value: '5' });
    expect(parseCondition('amount_inr<=5')).toEqual({ field: 'amount_inr', op: '<=', value: '5' });
    expect(parseCondition('access_level != admin')).toEqual({ field: 'access_level', op: '!=', value: 'admin' });
    expect(parseCondition('a > 1')?.valueOf()).toMatchObject({ op: '>' });
    expect(parseCondition('a < 1')).toMatchObject({ op: '<' });
    expect(parseCondition('a = x')).toMatchObject({ op: '=' });
  });

  it('accepts "always" and quoted values', () => {
    expect(parseCondition('Always')).toBe('always');
    expect(parseCondition('country = "India"')).toEqual({ field: 'country', op: '=', value: 'India' });
  });

  it('rejects text that is not field op value', () => {
    expect(parseCondition('amount is big')).toBeNull();
    expect(parseCondition('amount_inr >')).toBeNull();
    expect(parseCondition('amount_inr >> 5')).toBeNull();
    expect(parseCondition('amount_inr => 5')).toBeNull();
    expect(parseCondition('')).toBeNull();
  });
});

describe('parsePolicy', () => {
  it('parses the sample policy with no errors', () => {
    const policy = parsePolicy(SAMPLE_ROWS, KNOWN);
    expect(policy.errors).toEqual([]);
    expect(policy.rules).toHaveLength(8);
    expect(policy.rules[7]).toMatchObject({ action: '*', condition: 'catch-all', risk: 'HIGH', approver: 'ops-lead' });
  });

  it('reports bad rows instead of guessing', () => {
    const policy = parsePolicy(
      [
        ['approve_spend', 'amount is big', 'HIGH', 'finance-lead'], // bad condition
        ['grant_system_access', 'access_level = admin', 'MAYBE', 'x'], // bad risk
        ['approve_spnd', 'amount_inr > 1', 'LOW', '-'], // typo in action
        ['create_vendor', 'data_access_level = sensitive', 'HIGH', '-'], // HIGH without approver
        ['publish_vendor_page', 'always'], // missing columns
        ['', '', '', ''], // empty row: ignored, not an error
      ],
      KNOWN
    );
    expect(policy.rules).toEqual([]);
    expect(policy.errors.map((e) => [e.row, e.action])).toEqual([
      [1, 'approve_spend'],
      [2, 'grant_system_access'],
      [3, null],
      [4, 'create_vendor'],
      [5, null],
    ]);
    expect(policy.errors[2].reason).toContain('unknown action');
  });
});

describe('conditionMatches', () => {
  it('compares numbers as numbers', () => {
    const rule = { field: 'amount_inr', op: '>' as const, value: '100000' };
    expect(conditionMatches(rule, { amount_inr: 240000 })).toBe(true);
    expect(conditionMatches(rule, { amount_inr: '240000' })).toBe(true);
    expect(conditionMatches(rule, { amount_inr: 99999 })).toBe(false);
    expect(conditionMatches(rule, { amount_inr: 'lots' })).toBe(false);
  });

  it('compares text case-insensitively and treats a missing field as no match', () => {
    const rule = { field: 'access_level', op: '=' as const, value: 'admin' };
    expect(conditionMatches(rule, { access_level: 'ADMIN' })).toBe(true);
    expect(conditionMatches(rule, {})).toBe(false);
  });
});

describe('decide', () => {
  const policy = parsePolicy(SAMPLE_ROWS, KNOWN);

  it('applies the first matching rule', () => {
    expect(decide(policy, 'approve_spend', { amount_inr: 240000 })).toMatchObject({ risk: 'HIGH', approver: 'finance-lead' });
    expect(decide(policy, 'approve_spend', { amount_inr: 50000 })).toMatchObject({ risk: 'LOW', approver: null });
    expect(decide(policy, 'approve_spend', { amount_inr: 100000 }).matchedRule).toContain('row 2');
  });

  it('falls back to the catch-all row when no rule matches', () => {
    const decision = decide(policy, 'grant_system_access', { access_level: 'write' });
    expect(decision).toMatchObject({ risk: 'HIGH', approver: 'ops-lead' });
    expect(decision.matchedRule).toContain('row 8');
  });

  it('still fails safe when the table has no catch-all row', () => {
    const noCatchAll = parsePolicy(SAMPLE_ROWS.slice(0, 7), KNOWN);
    expect(decide(noCatchAll, 'grant_system_access', { access_level: 'write' })).toEqual({
      risk: 'HIGH',
      approver: 'ops-lead',
      matchedRule: 'no matching rule (built-in fail safe)',
    });
  });

  it('treats an action with a broken row as HIGH, even if a later LOW rule would match', () => {
    const broken = parsePolicy(
      [
        ['approve_spend', 'amount_inr >> 5', 'HIGH', 'finance-lead'],
        ['approve_spend', 'amount_inr <= 100000', 'LOW', '-'],
      ],
      KNOWN
    );
    const decision = decide(broken, 'approve_spend', { amount_inr: 10 });
    expect(decision.risk).toBe('HIGH');
    expect(decision.matchedRule).toContain('policy error on row 1');
  });

  it('denies BLOCK rules', () => {
    const blocked = parsePolicy([['grant_system_access', 'system = payroll', 'BLOCK', '-']], KNOWN);
    expect(decide(blocked, 'grant_system_access', { system: 'Payroll' }).risk).toBe('BLOCK');
  });
});

describe('extractTableRows', () => {
  it('reads cells from Confluence storage format and drops the header', () => {
    const html = `<p>Intro</p><table><tbody>
      <tr><th><p><strong>Action</strong></p></th><th>Condition</th><th>Risk</th><th>Approver</th></tr>
      <tr><td><p>approve_spend</p></td><td><p>amount_inr &gt; 100000</p></td><td>HIGH</td><td>finance-lead</td></tr>
      <tr><td>publish_vendor_page</td><td>always</td><td>LOW</td><td>-</td></tr>
    </tbody></table>`;
    expect(extractTableRows(html)).toEqual([
      ['approve_spend', 'amount_inr > 100000', 'HIGH', 'finance-lead'],
      ['publish_vendor_page', 'always', 'LOW', '-'],
    ]);
  });

  it('returns no rows when the page has no table', () => {
    expect(extractTableRows('<p>no table here</p>')).toEqual([]);
  });
});
