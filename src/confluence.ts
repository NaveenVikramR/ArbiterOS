// Small helpers around the Confluence REST API (v2). The app calls it as itself (asApp).

import api, { route } from '@forge/api';

export interface ConfluencePage {
  id: string;
  title: string;
  spaceId: string;
  version: number;
  body: string; // storage format (XHTML)
  url: string;
}

async function request(path: ReturnType<typeof route>, init?: { method: string; body: unknown }) {
  const response = await api.asApp().requestConfluence(path, {
    method: init?.method ?? 'GET',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: init ? JSON.stringify(init.body) : undefined,
  });
  if (!response.ok) {
    throw new Error(`Confluence ${init?.method ?? 'GET'} failed: ${response.status} ${(await response.text()).slice(0, 200)}`);
  }
  return response.json();
}

function toPage(raw: any, baseUrl: string): ConfluencePage {
  return {
    id: raw.id,
    title: raw.title,
    spaceId: raw.spaceId,
    version: raw.version?.number ?? 1,
    body: raw.body?.storage?.value ?? '',
    url: raw._links?.webui ? `${baseUrl}${raw._links.webui}` : '',
  };
}

export async function findPageByTitle(title: string): Promise<ConfluencePage | null> {
  const data = await request(route`/wiki/api/v2/pages?title=${title}&body-format=storage&limit=1`);
  const raw = data.results?.[0];
  return raw ? toPage(raw, data._links?.base ?? '') : null;
}

export async function firstGlobalSpaceId(): Promise<string> {
  const data = await request(route`/wiki/api/v2/spaces?type=global&status=current&limit=1`);
  const space = data.results?.[0];
  if (!space) throw new Error('no Confluence space found to hold the policy page');
  return space.id;
}

export async function createPage(spaceId: string, title: string, body: string): Promise<ConfluencePage> {
  const raw = await request(route`/wiki/api/v2/pages`, {
    method: 'POST',
    body: { spaceId, status: 'current', title, body: { representation: 'storage', value: body } },
  });
  return toPage(raw, raw._links?.base ?? '');
}

export async function updatePage(page: ConfluencePage, body: string): Promise<ConfluencePage> {
  const raw = await request(route`/wiki/api/v2/pages/${page.id}`, {
    method: 'PUT',
    body: {
      id: page.id,
      status: 'current',
      title: page.title,
      body: { representation: 'storage', value: body },
      version: { number: page.version + 1 },
    },
  });
  return toPage(raw, raw._links?.base ?? '');
}

/** Account IDs of everyone who saved a version of the page newer than `afterVersion` (newest 100 versions). */
export async function pageEditorsSince(pageId: string, afterVersion: number): Promise<string[]> {
  const data = await request(route`/wiki/api/v2/pages/${pageId}/versions?limit=100`);
  const authors = (data.results ?? [])
    .filter((v: any) => Number(v.number) > afterVersion)
    .map((v: any) => String(v.authorId ?? ''))
    .filter((id: string) => id !== '');
  return [...new Set<string>(authors)];
}
