// A fingerprint of exactly what an approver is approving.
//
//   request_hash = SHA-256( canonical JSON of { action, input, caller } )
//
// It is computed when the approval item is created, stored next to the request, and shown (shortened)
// on the Jira item. When the item is approved, the hash is computed again from the stored request.
// If someone edited the stored request in the database in between, the two no longer match and the
// action does not run.

import { createHash } from 'crypto';
import { ActionInput } from '../actions/definitions';
import { Caller } from '../governed';
import { canonicalJson } from '../ledger/hash';

export function requestHash(action: string, input: ActionInput, caller: Caller): string {
  return createHash('sha256').update(canonicalJson({ action, input, caller })).digest('hex');
}

/** The first 12 characters, for showing on the Jira item and in messages. */
export function shortHash(hash: string): string {
  return hash.slice(0, 12);
}
