// Reads and writes the "ArbiterOS Ledger Anchors" Confluence page. The logic itself is in anchor.ts.

import { ConfluencePage, createPage, findPageByTitle, firstGlobalSpaceId, updatePage } from '../confluence';
import { extractTableRows } from '../policy/table';
import {
  ANCHOR_HEADER, ANCHOR_PAGE_BODY, ANCHOR_PAGE_TITLE, AnchorCheck, appendAnchorRow, checkAnchors, combineVerify,
  formatAnchorTime, FullVerify, parseAnchors, recordToAnchor,
} from './anchor';
import { LedgerRecord, verifyChain } from './hash';
import { readLedger } from './store';

async function getAnchorPage(createIfMissing: boolean): Promise<ConfluencePage | null> {
  const existing = await findPageByTitle(ANCHOR_PAGE_TITLE);
  if (existing || !createIfMissing) return existing;
  await createPage(await firstGlobalSpaceId(), ANCHOR_PAGE_TITLE, ANCHOR_PAGE_BODY);
  return findPageByTitle(ANCHOR_PAGE_TITLE); // re-read to get the body, version and link
}

/** Checks the page's anchors against the records. A page row that can't be read means "not checked". */
function checkPage(records: LedgerRecord[], page: ConfluencePage): AnchorCheck {
  const { anchors, errors } = parseAnchors(extractTableRows(page.body, ANCHOR_HEADER));
  const check = checkAnchors(records, anchors);
  if (errors.length > 0 && check.status !== 'mismatch') {
    return { status: 'unreadable', reason: `anchors page ${errors[0]}` };
  }
  return check;
}

/** Chain check + anchor check. Never throws because of Confluence: an unreadable page is reported as such. */
export async function verifyAll(): Promise<FullVerify & { anchorsUrl: string | null; records: LedgerRecord[] }> {
  const records = await readLedger();
  let check: AnchorCheck;
  let anchorsUrl: string | null = null;
  try {
    const page = await getAnchorPage(false);
    anchorsUrl = page?.url ?? null;
    check = page ? checkPage(records, page) : { status: 'none' };
  } catch (error) {
    check = { status: 'unreadable', reason: String((error as Error)?.message ?? error).slice(0, 150) };
  }
  return { ...combineVerify(verifyChain(records), check), anchorsUrl, records };
}

export interface AnchorResult {
  status: 'anchored' | 'nothing-new' | 'refused';
  message: string;
  seq?: number;
}

/**
 * Writes the newest record's hash to the anchors page. Does nothing when there is nothing new, and
 * refuses when the ledger does not verify: anchoring a tampered ledger would make it look trusted.
 * Safe to run twice at once: the second page update fails on the page version and adds nothing.
 */
export async function anchorNow(): Promise<AnchorResult> {
  const records = await readLedger();
  const page = await getAnchorPage(true);
  if (!page) throw new Error('the anchors page could not be created');

  const verify = combineVerify(verifyChain(records), checkPage(records, page));
  if (verify.level !== 'intact') return { status: 'refused', message: `Not anchored. ${verify.message}` };

  const { anchors } = parseAnchors(extractTableRows(page.body, ANCHOR_HEADER));
  const record = recordToAnchor(records, anchors);
  if (!record) {
    return {
      status: 'nothing-new',
      message: records.length ? `Nothing new: record #${records.length} is already anchored.` : 'The ledger is empty: nothing to anchor yet.',
    };
  }
  await updatePage(page, appendAnchorRow(page.body, formatAnchorTime(new Date().toISOString()), record));
  return { status: 'anchored', seq: record.seq, message: `Anchored record #${record.seq} (hash ${record.hash.slice(0, 12)}…) on the anchors page.` };
}
