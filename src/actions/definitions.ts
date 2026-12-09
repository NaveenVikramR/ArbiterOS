// The four business actions and their input rules.
// Validation happens before the policy check, so bad input never reaches an approver.

export const ACTION_NAMES = ['create_vendor', 'approve_spend', 'grant_system_access', 'publish_vendor_page'] as const;
export type ActionName = (typeof ACTION_NAMES)[number];

export type ActionInput = Record<string, unknown>;

export function formatInr(amount: number): string {
  return `₹${amount.toLocaleString('en-IN')}`; // 240000 -> ₹2,40,000
}

// Fields every action accepts in addition to its own. They describe the call, not the business data.
export const META_FIELDS = ['agent_name', 'reason'] as const;

interface FieldRule {
  required: boolean;
  type: 'string' | 'number';
  allowed?: string[]; // for string fields with a fixed set of values
  min?: number; // for number fields
}

const FIELDS: Record<ActionName, Record<string, FieldRule>> = {
  create_vendor: {
    name: { required: true, type: 'string' },
    category: { required: true, type: 'string' },
    country: { required: true, type: 'string' },
    contact: { required: true, type: 'string' },
    data_access_level: { required: true, type: 'string', allowed: ['none', 'internal', 'sensitive'] },
  },
  approve_spend: {
    vendor: { required: true, type: 'string' },
    amount_inr: { required: true, type: 'number', min: 1 },
    purpose: { required: true, type: 'string' },
  },
  grant_system_access: {
    vendor: { required: true, type: 'string' },
    system: { required: true, type: 'string' },
    access_level: { required: true, type: 'string', allowed: ['read', 'write', 'admin'] },
  },
  publish_vendor_page: {
    vendor: { required: true, type: 'string' },
  },
};

export function isActionName(name: string): name is ActionName {
  return (ACTION_NAMES as readonly string[]).includes(name);
}

/**
 * Checks the input and returns a cleaned copy (trimmed strings, numbers as numbers, only known fields).
 * Throws an Error with a readable message when the input is invalid.
 */
export function validateInput(action: ActionName, input: ActionInput): ActionInput {
  const clean: ActionInput = {};
  for (const [field, rule] of Object.entries(FIELDS[action])) {
    const raw = input[field];
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      if (rule.required) throw new Error(`missing required field "${field}"`);
      continue;
    }
    if (rule.type === 'number') {
      const value = Number(raw);
      if (!Number.isFinite(value)) throw new Error(`"${field}" must be a number`);
      if (rule.min !== undefined && value < rule.min) throw new Error(`"${field}" must be at least ${rule.min}`);
      clean[field] = value;
    } else {
      const value = String(raw).trim();
      if (rule.allowed && !rule.allowed.includes(value.toLowerCase())) {
        throw new Error(`"${field}" must be one of: ${rule.allowed.join(', ')}`);
      }
      clean[field] = rule.allowed ? value.toLowerCase() : value;
    }
  }
  return clean;
}
