// Ledger anchors: copies of the latest ledger hash, written to a Confluence page outside the database.
//
// The hash chain alone catches an edited record, but someone with full database access could edit a
// record AND recompute every hash after it. An anchor is a hash we wrote down somewhere else earlier.
// If record #N no longer has the hash anchored for it, the ledger was rewritten.
//
// Pure functions only (tested without Forge). Reading and writing the page lives in anchorPage.ts.

import { describeVerify } from './audit';
import { LedgerRecord, VerifyResult } from './hash';

export const ANCHOR_PAGE_TITLE = 'ArbiterOS Ledger Anchors';
export const ANCHOR_HEADER = 'Anchored at';

export interface Anchor {
  row: number; // row on the anchors page, counted from 1 (header not counted)
  anchoredAt: string; // when it was written, as shown on the page
  seq: number; // the ledger record it covers
  hash: string; // that record's full SHA-256 hash
}

export const ANCHOR_PAGE_BODY = `
<p>Written by ArbiterOS. Each row is a copy of the audit ledger's latest hash at that time. The app adds a row
every hour when there are new records. Verification checks that every anchored record still has exactly this
hash, which catches a ledger that was edited and had its hashes recomputed.</p>
<p><strong>Do not edit this table.</strong> Every change to this page is kept in its page history.</p>
<table><tbody>
<tr><th>${ANCHOR_HEADER}</th><th>Record</th><th>Hash (SHA-256)</th></tr>
</tbody></table>`;

/** Reads anchors from the table rows (header already removed). Any unreadable row is reported. */
export function parseAnchors(rows: string[][]): { anchors: Anchor[]; errors: string[] } {
  const anchors: Anchor[] = [];
  const errors: string[] = [];
  rows.forEach((cells, i) => {
    const row = i + 1;
    const [anchoredAt = '', record = '', hash = ''] = cells;
    const seq = /^#?(\d+)$/.exec(record.trim());
    if (!seq) return errors.push(`row ${row}: record "${record}" is not a record number`);
    if (!/^[0-9a-f]{64}$/i.test(hash.trim())) return errors.push(`row ${row}: hash is not a 64-character SHA-256 hash`);
    anchors.push({ row, anchoredAt: anchoredAt.trim(), seq: Number(seq[1]), hash: hash.trim().toLowerCase() });
  });
  return { anchors, errors };
}

export type AnchorCheck =
  | { status: 'none' } // no anchors written yet
  | { status: 'ok'; checked: number; latest: Anchor }
  | { status: 'mismatch'; reason: string; firstUntrusted: number }
  | { status: 'unreadable'; reason: string }; // page or rows could not be read: nothing was checked

/**
 * Checks every anchor against the ledger, oldest first. At the first anchor that fails, the change must
 * be after the last anchor that still matched, so trust is lost from there on.
 */
export function checkAnchors(records: LedgerRecord[], anchors: Anchor[]): AnchorCheck {
  if (anchors.length === 0) return { status: 'none' };
  let lastGood = 0;
  for (const anchor of anchors) {
    const record = records.find((r) => r.seq === anchor.seq);
    if (!record) {
      return {
        status: 'mismatch',
        firstUntrusted: lastGood + 1,
        reason: `the anchor written ${anchor.anchoredAt} covers record #${anchor.seq}, but the ledger now has only ` +
          `${records.length} records: records were deleted`,
      };
    }
    if (record.hash !== anchor.hash) {
      return {
        status: 'mismatch',
        firstUntrusted: lastGood + 1,
        reason: `record #${anchor.seq} no longer matches the anchor written ${anchor.anchoredAt}, so a record ` +
          `between #${lastGood + 1} and #${anchor.seq} was changed and the hashes after it recomputed`,
      };
    }
    lastGood = Math.max(lastGood, anchor.seq);
  }
  return { status: 'ok', checked: anchors.length, latest: anchors[anchors.length - 1] };
}

/** The newest record if it is not anchored yet, otherwise null (nothing new to anchor). */
export function recordToAnchor(records: LedgerRecord[], anchors: Anchor[]): LedgerRecord | null {
  const last = records[records.length - 1];
  if (!last) return null;
  const lastAnchored = anchors.length ? Math.max(...anchors.map((a) => a.seq)) : 0;
  return last.seq > lastAnchored ? last : null;
}

/** Adds one row to the end of the first table in the page body. */
export function appendAnchorRow(body: string, anchoredAt: string, record: LedgerRecord): string {
  const row = `<tr><td>${anchoredAt}</td><td>#${record.seq}</td><td><code>${record.hash}</code></td></tr>`;
  const end = body.search(/<\/tbody>|<\/table>/i);
  if (end === -1) throw new Error('the anchors page has no table to add to');
  return body.slice(0, end) + row + body.slice(end);
}

/** "2026-12-09T10:05:33.120Z" -> "2026-12-09 10:05 UTC" */
export function formatAnchorTime(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export type VerifyLevel = 'intact' | 'warning' | 'broken';

export interface FullVerify {
  level: VerifyLevel;
  ok: boolean; // false only when something was found wrong
  count: number;
  brokenAt: number | null; // first record that can no longer be trusted
  message: string;
}

/** Puts the chain check and the anchor check together into one result and one honest message. */
export function combineVerify(chain: VerifyResult, anchors: AnchorCheck): FullVerify {
  const count = chain.count;
  const chainMessage = describeVerify(chain);
  if (!chain.ok) return { level: 'broken', ok: false, count, brokenAt: chain.brokenAt, message: chainMessage };

  switch (anchors.status) {
    case 'none':
      return {
        level: 'intact', ok: true, count, brokenAt: null,
        message: `${chainMessage} No anchors yet: the first one is written within an hour (or use Anchor now).`,
      };
    case 'ok': {
      const { latest, checked } = anchors;
      const newer = count > latest.seq
        ? ` Records #${latest.seq + 1} to #${count} are newer than the latest anchor and are protected by the hash chain only until the next one.`
        : '';
      return {
        level: 'intact', ok: true, count, brokenAt: null,
        message: `${chainMessage} Anchors: ${checked} checked, and record #${latest.seq} matches the latest anchor (written ${latest.anchoredAt}).${newer}`,
      };
    }
    case 'unreadable':
      return {
        level: 'warning', ok: true, count, brokenAt: null,
        message: `${chainMessage} WARNING: the anchors could not be checked (${anchors.reason}), so a ledger whose hashes were recomputed would not be detected right now.`,
      };
    case 'mismatch': {
      const from = anchors.firstUntrusted;
      const untrusted = from > count ? ''
        : from === count ? ` Record #${from} can no longer be trusted.`
        : ` Records #${from} to #${count} can no longer be trusted.`;
      return {
        level: 'broken', ok: false, count, brokenAt: anchors.firstUntrusted <= count ? anchors.firstUntrusted : null,
        message: `Ledger REWRITTEN: the hash chain is consistent, but ${anchors.reason}.${untrusted}`,
      };
    }
  }
}
