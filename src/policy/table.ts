// Reads the first table out of a Confluence page body ("storage format", which is XHTML).
// Kept separate from the parser so each piece is small and testable on its own.

const ENTITIES: Record<string, string> = {
  '&gt;': '>',
  '&lt;': '<',
  '&amp;': '&',
  '&quot;': '"',
  '&#39;': "'",
  '&nbsp;': ' ',
  '&#160;': ' ',
};

function cellText(html: string): string {
  const noTags = html.replace(/<[^>]+>/g, ' ');
  const decoded = noTags.replace(/&[a-z#0-9]+;/gi, (entity) => ENTITIES[entity] ?? entity);
  return decoded.replace(/\s+/g, ' ').trim();
}

/** Returns the rows of the first table, without its header row. */
export function extractTableRows(storageHtml: string): string[][] {
  const table = /<table[\s\S]*?<\/table>/i.exec(storageHtml);
  if (!table) return [];

  const rows: string[][] = [];
  for (const rowMatch of table[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
    const cells = [...rowMatch[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((cell) => cellText(cell[1]));
    rows.push(cells);
  }

  // Drop the header row: the one whose first cell says "Action".
  if (rows.length > 0 && rows[0][0]?.toLowerCase() === 'action') rows.shift();
  return rows;
}
