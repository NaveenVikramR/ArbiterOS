// DEV-ONLY demo of tampering, shared by the Rovo action (tamper_ledger) and the admin page.
//   tamper  - edit a record without fixing its hash (the hash chain catches it)
//   rewrite - edit a record and recompute every hash after it (only the anchors catch it)
//   restore - undo either one: put the original text back and recompute the original hashes
// Refused everywhere except the development environment.

import { getAppContext } from '@forge/api';
import { restoredOutcome, tamperAllowed, tamperedOutcome } from './audit';
import { tamperUnsafe } from './store';

export const TAMPER_MODES = ['tamper', 'rewrite', 'restore'] as const;

export function devToolsEnabled(): boolean {
  return tamperAllowed(getAppContext().environmentType);
}

export async function runTamper(recordNumber: unknown, modeInput: unknown) {
  const environment = getAppContext().environmentType;
  if (!tamperAllowed(environment)) {
    return { status: 'refused', message: `Tampering is only available in the development environment (this is ${environment}).` };
  }
  const seq = Number(recordNumber);
  if (!Number.isInteger(seq) || seq < 1) return { status: 'failed', message: 'The record number must be a whole number such as 3.' };
  const mode = String(modeInput ?? 'tamper').trim().toLowerCase();
  if (!(TAMPER_MODES as readonly string[]).includes(mode)) {
    return { status: 'failed', message: 'mode must be tamper, rewrite or restore.' };
  }

  const outcome = await tamperUnsafe(seq, mode === 'restore' ? restoredOutcome : tamperedOutcome, mode !== 'tamper');
  if (outcome === null) return { status: 'failed', message: `There is no record #${seq}.` };

  const messages: Record<string, string> = {
    tamper: `Record #${seq} was edited directly in the database (hash NOT updated). Verify to see it caught.`,
    rewrite: `Record #${seq} was edited AND every hash from #${seq} on was recomputed, as someone with full database ` +
      `access could. The hash chain now looks consistent; verify to see the anchors catch it.`,
    restore: `Record #${seq} restored to its original outcome and the original hashes recomputed. Verify to confirm.`,
  };
  const status = mode === 'restore' ? 'restored' : mode === 'rewrite' ? 'rewritten' : 'tampered';
  return { status, message: messages[mode], outcome };
}
