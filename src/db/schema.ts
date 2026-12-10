// Database tables (Forge SQL, MySQL-compatible). Migrations only ever get added, never edited:
// Forge remembers which ones already ran on each installation.

import { migrationRunner } from '@forge/sql';

const migrations = migrationRunner
  .enqueue(
    'v001_create_vendors',
    `CREATE TABLE IF NOT EXISTS vendors (
       id INT PRIMARY KEY AUTO_INCREMENT,
       name VARCHAR(200) NOT NULL UNIQUE,
       category VARCHAR(100) NOT NULL,
       country VARCHAR(100) NOT NULL,
       contact VARCHAR(200) NOT NULL,
       data_access_level VARCHAR(20) NOT NULL,
       created_at VARCHAR(40) NOT NULL
     )`
  )
  .enqueue(
    'v002_create_spends',
    `CREATE TABLE IF NOT EXISTS spends (
       id INT PRIMARY KEY AUTO_INCREMENT,
       vendor VARCHAR(200) NOT NULL,
       amount_inr BIGINT NOT NULL,
       purpose VARCHAR(500) NOT NULL,
       created_at VARCHAR(40) NOT NULL
     )`
  )
  .enqueue(
    'v003_create_access_grants',
    `CREATE TABLE IF NOT EXISTS access_grants (
       id INT PRIMARY KEY AUTO_INCREMENT,
       vendor VARCHAR(200) NOT NULL,
       system_name VARCHAR(200) NOT NULL,
       access_level VARCHAR(20) NOT NULL,
       created_at VARCHAR(40) NOT NULL
     )`
  )
  .enqueue(
    // seq is the primary key: if two calls race to write record #5, the database rejects
    // the second one and it retries as #6. That keeps the hash chain a single line.
    'v004_create_ledger',
    `CREATE TABLE IF NOT EXISTS ledger (
       seq INT PRIMARY KEY,
       timestamp VARCHAR(40) NOT NULL,
       platform VARCHAR(20) NOT NULL,
       agent VARCHAR(200) NOT NULL,
       user_id VARCHAR(200) NOT NULL,
       action VARCHAR(50) NOT NULL,
       input TEXT NOT NULL,
       matched_rule TEXT NOT NULL,
       decision VARCHAR(30) NOT NULL,
       approver VARCHAR(100) NOT NULL,
       outcome TEXT NOT NULL,
       jira_key VARCHAR(30) NOT NULL,
       prev_hash VARCHAR(64) NOT NULL,
       hash VARCHAR(64) NOT NULL
     )`
  )
  .enqueue(
    // One row per HIGH call waiting in Jira. The input to run is stored here, server-side,
    // so nothing edited into the Jira ticket can change what gets executed.
    'v005_create_pending_actions',
    `CREATE TABLE IF NOT EXISTS pending_actions (
       jira_key VARCHAR(30) PRIMARY KEY,
       action VARCHAR(50) NOT NULL,
       input_json TEXT NOT NULL,
       ledger_input TEXT NOT NULL,
       caller_json TEXT NOT NULL,
       matched_rule TEXT NOT NULL,
       approver_role VARCHAR(100) NOT NULL,
       status VARCHAR(20) NOT NULL,
       result TEXT,
       created_at VARCHAR(40) NOT NULL,
       finished_at VARCHAR(40)
     )`
  )
  .enqueue(
    // One row per vendor while a spend for it is being checked (see db/spendLock.ts).
    // lock_key is the primary key, so only one call can insert it at a time.
    'v006_create_spend_locks',
    `CREATE TABLE IF NOT EXISTS spend_locks (
       lock_key VARCHAR(200) PRIMARY KEY,
       holder VARCHAR(64) NOT NULL,
       expires_at BIGINT NOT NULL
     )`
  )
  // Approvals bound to the exact request (approvals/requestHash.ts). Older rows keep NULL.
  .enqueue('v007_pending_request_id', `ALTER TABLE pending_actions ADD COLUMN request_id VARCHAR(100) NULL`)
  .enqueue('v008_pending_request_hash', `ALTER TABLE pending_actions ADD COLUMN request_hash VARCHAR(64) NULL`)
  .enqueue(
    // The outbox (execution.ts): one row per allowed action, written BEFORE it runs.
    // status 'executing' -> 'done'. A row left in 'executing' is finished by the recovery job.
    'v009_create_executions',
    `CREATE TABLE IF NOT EXISTS executions (
       request_id VARCHAR(100) PRIMARY KEY,
       action VARCHAR(50) NOT NULL,
       input_json TEXT NOT NULL,
       entry_json TEXT NOT NULL,
       success_decision VARCHAR(30) NOT NULL,
       failure_decision VARCHAR(30) NOT NULL,
       status VARCHAR(20) NOT NULL,
       ledger_seq INT NULL,
       started_at BIGINT NOT NULL
     )`
  )
  .enqueue(
    // Results of calls made with an idempotency_key, so a retry gets the first result back.
    // result_json is NULL while the first call is still running.
    'v010_create_idempotency',
    `CREATE TABLE IF NOT EXISTS idempotency (
       request_id VARCHAR(100) PRIMARY KEY,
       result_json TEXT NULL,
       created_at BIGINT NOT NULL
     )`
  )
  // Each action's rows carry the request ID, unique, so running the same request twice adds nothing.
  .enqueue('v011_vendors_request_id', `ALTER TABLE vendors ADD COLUMN request_id VARCHAR(100) NULL`)
  .enqueue('v012_vendors_request_id_unique', `CREATE UNIQUE INDEX vendors_request_id ON vendors (request_id)`)
  .enqueue('v013_spends_request_id', `ALTER TABLE spends ADD COLUMN request_id VARCHAR(100) NULL`)
  .enqueue('v014_spends_request_id_unique', `CREATE UNIQUE INDEX spends_request_id ON spends (request_id)`)
  .enqueue('v015_grants_request_id', `ALTER TABLE access_grants ADD COLUMN request_id VARCHAR(100) NULL`)
  .enqueue('v016_grants_request_id_unique', `CREATE UNIQUE INDEX access_grants_request_id ON access_grants (request_id)`)
  .enqueue(
    // Published policy versions (policy/lifecycle.ts). The gate decides from the highest version.
    'v017_create_policy_versions',
    `CREATE TABLE IF NOT EXISTS policy_versions (
       version INT PRIMARY KEY,
       rows_json TEXT NOT NULL,
       hash VARCHAR(64) NOT NULL,
       published_at VARCHAR(40) NOT NULL,
       requested_by VARCHAR(200) NOT NULL,
       approved_by VARCHAR(200) NOT NULL,
       jira_key VARCHAR(30) NOT NULL,
       draft_version INT NOT NULL
     )`
  )
  .enqueue(
    // A request to publish the draft, waiting for a second person in Jira. The rows are a snapshot:
    // what was dry-run is exactly what gets published, whatever happens to the draft page meanwhile.
    'v018_create_policy_publishes',
    `CREATE TABLE IF NOT EXISTS policy_publishes (
       jira_key VARCHAR(30) PRIMARY KEY,
       rows_json TEXT NOT NULL,
       content_hash VARCHAR(64) NOT NULL,
       draft_version INT NOT NULL,
       requested_by_id VARCHAR(200) NOT NULL,
       requested_by_name VARCHAR(200) NOT NULL,
       editors_json TEXT NOT NULL,
       dry_run TEXT NOT NULL,
       status VARCHAR(20) NOT NULL,
       created_at VARCHAR(40) NOT NULL
     )`
  )
  .enqueue(
    // Shadow mode: at most one row (id = 1), the draft being evaluated next to the live policy.
    'v019_create_policy_shadow',
    `CREATE TABLE IF NOT EXISTS policy_shadow (
       id INT PRIMARY KEY,
       rows_json TEXT NOT NULL,
       hash VARCHAR(64) NOT NULL,
       started_at BIGINT NOT NULL,
       ends_at BIGINT NOT NULL,
       started_by VARCHAR(200) NOT NULL
     )`
  )
  // Which policy version decided each record. NULL on records written before versions existed;
  // store.ts leaves NULLs out of the record, so those records hash exactly as before.
  .enqueue('v020_ledger_policy_version', `ALTER TABLE ledger ADD COLUMN policy_version INT NULL`)
  .enqueue('v021_ledger_policy_hash', `ALTER TABLE ledger ADD COLUMN policy_hash VARCHAR(64) NULL`)
  .enqueue(
    // Quarantined agents (policy/behaviour.ts): one row per platform + account, its latest quarantine.
    // released_at is NULL while the quarantine is in force.
    'v022_create_quarantine',
    `CREATE TABLE IF NOT EXISTS quarantine (
       identity VARCHAR(250) PRIMARY KEY,
       agent VARCHAR(300) NOT NULL,
       reason TEXT NOT NULL,
       started_at VARCHAR(40) NOT NULL,
       released_at VARCHAR(40) NULL,
       released_by VARCHAR(200) NULL
     )`
  );

let migrated = false;

/** Creates any missing tables. Cheap after the first call in a warm function. */
export async function ensureSchema(): Promise<void> {
  if (migrated) return;
  await migrations.run();
  migrated = true;
}
