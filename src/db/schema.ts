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
  );

let migrated = false;

/** Creates any missing tables. Cheap after the first call in a warm function. */
export async function ensureSchema(): Promise<void> {
  if (migrated) return;
  await migrations.run();
  migrated = true;
}
