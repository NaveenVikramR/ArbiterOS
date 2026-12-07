// Day-1 hello world: one handler per platform check.
import { createHash } from 'crypto';
import { sql, migrationRunner } from '@forge/sql';

// Check 6: Node crypto works in the Forge runtime.
export async function ping(payload: { message?: string }, context: unknown) {
  const message = payload.message ?? '';
  const hash = createHash('sha256').update(message).digest('hex');
  console.log('ping called', JSON.stringify({ payload, context }));
  return { message, sha256: hash, at: new Date().toISOString() };
}

// Check 5: Forge SQL works (create table, insert, count).
const migrations = migrationRunner.enqueue(
  'v001_create_day1_check',
  `CREATE TABLE IF NOT EXISTS day1_check (
     id INT PRIMARY KEY AUTO_INCREMENT,
     note VARCHAR(200) NOT NULL,
     created_at VARCHAR(40) NOT NULL
   )`
);

export async function sqlCheck(payload: { note?: string }) {
  await migrations.run();
  await sql
    .prepare('INSERT INTO day1_check (note, created_at) VALUES (?, ?)')
    .bindParams(payload.note ?? 'hello', new Date().toISOString())
    .execute();
  const result = await sql.prepare<{ total: number }>('SELECT COUNT(*) AS total FROM day1_check').execute();
  return { rows: result.rows[0]?.total ?? 0 };
}

// Check 4: Jira trigger fires on update; log any status change from the changelog.
export async function onIssueUpdated(event: any, context: any) {
  const items: any[] = event?.changelog?.items ?? [];
  const statusChange = items.find((item) => item.field === 'status');
  console.log(
    'issue updated',
    event?.issue?.key,
    statusChange ? `status: ${statusChange.fromString} -> ${statusChange.toString}` : 'no status change'
  );
}

// Temporary: can this install call the Confluence API?
import api, { route } from '@forge/api';
export async function confluenceCheck(_payload: unknown, context: any) {
  const res = await api.asApp().requestConfluence(route`/wiki/api/v2/spaces?limit=3`);
  const body = await res.text();
  console.log('confluence check', context?.installContext, res.status, body.slice(0, 300));
  return { status: res.status, installContext: context?.installContext, body: body.slice(0, 500) };
}

// Temporary: which database does each installation see?
export async function dbProbe(_request: unknown, context: any) {
  const result = await sqlCheck({ note: 'probe ' + context?.installContext });
  const confluence = await confluenceCheck({}, context);
  return {
    statusCode: 200,
    headers: { 'Content-Type': ['application/json'] },
    body: JSON.stringify({ installContext: context?.installContext, rows: result.rows, confluenceStatus: confluence.status, confluenceBody: confluence.body.slice(0, 150) }),
  };
}
