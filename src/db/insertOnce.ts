// Inserting a row whose key may already exist, on Forge SQL.
//
// Two shortcuts don't work there, as found on the live site (docs/e2e-run.md):
//   - a duplicate key comes back as a generic "Unknown SQL execution error", without the word "duplicate";
//   - INSERT ... ON DUPLICATE KEY UPDATE reports 1 affected row for an existing key too, like a new row.
// So: run a plain INSERT. If it fails, look the key up. If the row is there, the key was taken
// (by another call, or an earlier run); if it isn't, the error was real and is passed on.

export async function insertOnce(insert: () => Promise<unknown>, exists: () => Promise<boolean>): Promise<'inserted' | 'exists'> {
  try {
    await insert();
    return 'inserted';
  } catch (error) {
    if (await exists()) return 'exists';
    throw error;
  }
}
