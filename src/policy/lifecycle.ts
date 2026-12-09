// The policy lifecycle: draft -> dry run -> two-person publish -> numbered, hashed version.
//
//   - People edit the DRAFT page. The gate never reads it.
//   - A dry run replays every past decision through the draft and says what would change.
//   - Publishing opens a Jira item. Someone who neither requested the change nor edited the draft must
//     approve it. Only then is the draft stored as the next version (v1, v2, ...) with a content hash.
//   - The gate decides from the latest published version, and every ledger record carries its number
//     and hash, so a decision can be explained as "decided under v7, row 3".
//   - Shadow mode (optional): for a set time the draft is evaluated next to the live policy, and the
//     ledger notes every call where the two disagree.
//
// This file holds the plain logic; Forge calls live in source.ts, db/policyStore.ts and the resolver.

import { createHash } from 'crypto';
import { canonicalJson } from '../ledger/hash';
import { Decision } from './matcher';
import { Risk } from './parser';
import { ReplayChange } from './replay';

export interface PolicyVersion {
  version: number;
  rows: string[][]; // the table rows as published
  hash: string; // policyHash(rows)
  publishedAt: string;
  requestedBy: string; // display name ("imported" for v1 taken from the old page)
  approvedBy: string; // display name, or "-" for the imported v1
  jiraKey: string; // the approval item, or "-"
  draftVersion: number; // the draft page's version number that was published (0 if none)
}

/** SHA-256 of the table's cells, trimmed, so formatting changes on the page don't change the hash. */
export function policyHash(rows: string[][]): string {
  const cells = rows.map((row) => row.map((cell) => cell.trim())).filter((row) => row.some((cell) => cell !== ''));
  return createHash('sha256').update(canonicalJson(cells)).digest('hex');
}

export const shortPolicyHash = (hash: string) => hash.slice(0, 12);

/** "v7 (1a2b3c4d5e6f)" */
export function versionLabel(version: number, hash: string): string {
  return `v${version} (${shortPolicyHash(hash)})`;
}

// --- Dry run ---

const NOUNS: Record<string, [string, string]> = {
  approve_spend: ['spend', 'spends'],
  grant_system_access: ['access grant', 'access grants'],
  create_vendor: ['vendor creation', 'vendor creations'],
  publish_vendor_page: ['vendor page publish', 'vendor page publishes'],
};
const VERBS: Record<Risk, string> = {
  LOW: 'would now run without approval',
  HIGH: 'would now need approval',
  BLOCK: 'would now be blocked',
};

/** "3 past spends would now run without approval, 1 past access grant would now be blocked." */
export function summarizeDryRun(checked: number, changes: ReplayChange[]): string {
  if (checked === 0) return 'No past decisions to compare against yet.';
  if (changes.length === 0) return `No change: all ${checked} past decisions come out the same under the draft.`;
  const groups = new Map<string, number>();
  for (const change of changes) {
    const key = `${change.action}|${change.after}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const parts = [...groups.entries()].map(([key, count]) => {
    const [action, after] = key.split('|') as [string, Risk];
    const [one, many] = NOUNS[action] ?? [action, action];
    return `${count} past ${count === 1 ? one : many} ${VERBS[after]}`;
  });
  return `${parts.join(', ')} (${changes.length} of ${checked} past decisions change).`;
}

// --- Two-person rule ---

/**
 * Returns why this person may NOT approve the publish, or null if they may.
 * The person who asked for the publish and everyone who edited the draft since the last publish are excluded.
 */
export function twoPersonRefusal(approver: string, requestedBy: string, editors: string[]): string | null {
  if (approver === requestedBy) return 'they requested this publish';
  if (editors.includes(approver)) return 'they edited the draft';
  return null;
}

// --- Shadow mode ---

/** A note for the ledger when the draft (in shadow mode) would decide differently, or null when they agree. */
export function shadowNote(live: Decision, shadow: Decision, shadowHash: string): string | null {
  if (live.risk === shadow.risk) return null;
  return `shadow: the draft (${shortPolicyHash(shadowHash)}) would decide ${shadow.risk} by ${shadow.matchedRule}`;
}
