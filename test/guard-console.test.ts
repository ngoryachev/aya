import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createProject } from '../src/seed.js';
import { checkRow } from '../src/guard/hook.js';
import { EMPTY_HOSTS } from '../src/guard/classify.js';

async function setup() {
  const c = makeTeam(); c.runner.scripts = {};
  const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
  const get = async (path: string, headers: Record<string, string> = {}) => {
    const r = await app.request(`/api${path}`, { headers: { authorization: `Bearer ${token}`, ...headers } });
    return { status: r.status, json: r.status === 200 ? await r.json() as any : null, etag: r.headers.get('etag') };
  };
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  const other = createProject(c.team, { name: 'Другой', goal: 'цель', executor: 'fake', start: false });
  const [dasha, dima] = c.team.agentsByRole(p.id, 'developer');
  const commands = ['npm test', 'git push origin main', 'gh pr view 12', 'curl https://example.org/a.json', 'x=git; $x push', 'rm -rf /opt/demo/cache'];
  const base = Date.parse('2026-12-20T10:00:00.000Z');
  let n = 0;
  const add = async (projectId: string, agentId: string, command: string) => {
    const row = await checkRow(command, { agentId, role: 'developer', projectId, taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc', secrets: [], mode: 'current', hosts: EMPTY_HOSTS, record: () => {}, branchOf: async () => 'feat' });
    // two rows share each instant: the page must still be exact by id
    c.db.insert('guard_checks', { ...row, at: new Date(base + Math.floor(n++ / 2) * 1000).toISOString() });
  };
  for (let i = 0; i < 30; i++) await add(p.id, i % 3 ? dasha!.id : dima!.id, commands[i % commands.length]!);
  await add(other.id, c.team.agentsByRole(other.id, 'developer')[0]!.id, 'npm test');
  return { ...c, get, add, p, dasha: dasha!, dima: dima! };
}

describe('the check log in the console', () => {
  it('pages newest first until the end, with no duplicates, only of the project', async () => {
    const { get, p } = await setup();
    const seen: any[] = []; let next: string | null = null;
    do {
      const r: any = await get(`/guard?project=${p.id}&limit=7${next ? `&cursor=${encodeURIComponent(next)}` : ''}`);
      expect(r.status).toBe(200);
      seen.push(...r.json.items); next = r.json.next;
    } while (next);
    expect(seen).toHaveLength(30);
    expect(new Set(seen.map((x) => x.id)).size).toBe(30);
    const keys = seen.map((x) => `${x.at}|${x.id}`);
    expect(keys).toEqual([...keys].sort().reverse());
    expect(seen.every((x) => x.agent && x.role === 'developer' && x.decision === 'shadow' && Array.isArray(x.parts))).toBe(true);
  });

  it('filters by class and by agent; counts follow the agent filter', async () => {
    const { get, p, dasha } = await setup();
    const all = (await get(`/guard?project=${p.id}`)).json;
    expect(Object.values(all.counts as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(30);
    expect(all.counts['repo.deploy']).toBe(5);
    expect(all.classes).toHaveLength(15);
    const deploys = (await get(`/guard?project=${p.id}&class=repo.deploy&limit=100`)).json;
    expect(deploys.items).toHaveLength(5);
    expect(deploys.items.every((x: any) => x.class === 'repo.deploy')).toBe(true);
    const mine = (await get(`/guard?project=${p.id}&agent=${dasha.id}&limit=100`)).json;
    expect(mine.items).toHaveLength(20);
    expect(mine.items.every((x: any) => x.agentId === dasha.id)).toBe(true);
    expect(Object.values(mine.counts as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(20);
  });

  it('a model row is listed with its source but not counted twice', async () => {
    const { get, p, db } = await setup();
    const parser = db.one<any>('guard_checks', "project_id = ? AND class = 'unknown'", p.id);
    db.insert('guard_checks', { ...parser, id: 'gc_model_1', at: new Date(Date.parse(parser.at) + 1).toISOString(), source: 'model', checkId: parser.id, class: 'repo.delete' });
    const all = (await get(`/guard?project=${p.id}&limit=100`)).json;
    expect(all.items).toHaveLength(31);
    expect(all.items.find((x: any) => x.id === 'gc_model_1')).toMatchObject({ source: 'model', class: 'repo.delete' });
    expect(Object.values(all.counts as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(30);
    expect(all.counts['repo.delete']).toBeUndefined();
  });

  it('an unknown class gives an empty page, not an error', async () => {
    const { get, p } = await setup();
    const r = await get(`/guard?project=${p.id}&class=no.such`);
    expect(r.status).toBe(200);
    expect(r.json.items).toEqual([]); expect(r.json.next).toBeNull();
  });

  it('the ETag changes after a new row', async () => {
    const { get, add, p, dima } = await setup();
    const first = await get(`/guard?project=${p.id}`);
    expect((await get(`/guard?project=${p.id}`, { 'if-none-match': first.etag! })).status).toBe(304);
    await add(p.id, dima.id, 'git fetch origin');
    const again = await get(`/guard?project=${p.id}`, { 'if-none-match': first.etag! });
    expect(again.status).toBe(200);
    expect(again.json.items).toHaveLength(30);
  });
});
