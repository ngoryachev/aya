import { afterEach, describe, expect, it, vi } from 'vitest';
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
  const post = async (path: string, body: unknown, method = 'POST') => {
    const r = await app.request(`/api${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  const other = createProject(c.team, { name: 'Другой', goal: 'цель', executor: 'fake', start: false });
  const [dasha, dima] = c.team.agentsByRole(p.id, 'developer');
  const commands = ['npm test', 'git push origin main', 'gh pr view 12', 'curl https://example.org/a.json', 'x=git; $x push', 'rm -rf /opt/demo/cache'];
  const base = Date.parse('2026-12-20T10:00:00.000Z');
  let n = 0;
  const add = async (projectId: string, agentId: string, command: string) => {
    const row = await checkRow(command, { agentId, role: 'developer', projectId, taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc', secrets: [], mode: 'current', hosts: EMPTY_HOSTS,
      table: { levels: () => c.team.guardTable.levels('developer', projectId) }, record: () => {}, branchOf: async () => 'feat' });
    // two rows share each instant: the page must still be exact by id
    c.db.insert('guard_checks', { ...row, at: new Date(base + Math.floor(n++ / 2) * 1000).toISOString() });
  };
  for (let i = 0; i < 30; i++) await add(p.id, i % 3 ? dasha!.id : dima!.id, commands[i % commands.length]!);
  await add(other.id, c.team.agentsByRole(other.id, 'developer')[0]!.id, 'npm test');
  return { ...c, get, post, add, p, dasha: dasha!, dima: dima! };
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

  it('rows carry the would-be level; the review (level 2) and sample filters; the reviewed mark', async () => {
    const { get, post, add, db, p, dasha } = await setup();
    const all = (await get(`/guard?project=${p.id}&limit=100`)).json;
    // the developer's starting levels: local 3, repo.read 3, the rest of these 1
    const byClass = Object.fromEntries(all.items.map((x: any) => [x.class, x.level]));
    expect(byClass).toEqual({ local: 3, 'repo.deploy': 1, 'repo.read': 3, 'ext.read.other': 1, unknown: 1, 'local.irreversible': 1 });
    expect(all.flags).toEqual({ review: 0, sample: 0 });
    // two writes to a feature branch: level 2 for a developer, for review
    await add(p.id, dasha.id, 'git push origin feat/a'); await add(p.id, dasha.id, 'git push origin feat/b');
    db.run("UPDATE guard_checks SET sample = 1 WHERE project_id = ? AND class = 'repo.read'", p.id);
    const review = (await get(`/guard?project=${p.id}&review=1&limit=100`)).json;
    expect(review.items.map((x: any) => [x.class, x.level])).toEqual([['repo.write', 2], ['repo.write', 2]]);
    expect(review.flags).toEqual({ review: 2, sample: 5 });
    expect(review.counts).toEqual({ 'repo.write': 2 });
    const sample = (await get(`/guard?project=${p.id}&sample=1&limit=100`)).json;
    expect(sample.items).toHaveLength(5);
    expect(sample.items.every((x: any) => x.sample === true && x.class === 'repo.read')).toBe(true);
    const id = review.items[0].id;
    const marked = await post(`/guard/checks/${id}/reviewed`, { reviewed: true });
    expect(marked.status).toBe(200);
    expect(marked.json).toMatchObject({ id, reviewedBy: 'owner' });
    expect((await get(`/guard?project=${p.id}&review=1`)).json.items.find((x: any) => x.id === id)).toMatchObject({ reviewedBy: 'owner', reviewedAt: expect.any(String) });
    expect((await post('/guard/checks/gc_missing/reviewed', {})).status).toBe(404);
    // no command text in the new columns
    expect(db.query("SELECT level, sample, reviewed_by, reviewed_at FROM guard_checks WHERE id = ?", id)).toEqual([{ level: 2, sample: 0, reviewed_by: 'owner', reviewed_at: expect.any(String) }]);
  });

  it('the class table: read with the project\'s hosts; the limits are 400 in the API', async () => {
    const { get, post, p } = await setup();
    await post('/guard/prod-hosts', { projectId: p.id, host: '203.0.113.10', folders: ['/srv/orders'], services: ['orders-api'] });
    await post('/guard/levels', { klass: 'prod.read', role: 'pm', level: 2, projectId: p.id });
    const t = (await get(`/guard/table?project=${p.id}`)).json;
    expect(t.rows).toHaveLength(15);
    expect(t.roles).toEqual(expect.arrayContaining(['pm', 'techlead', 'developer', 'architect', 'tester']));
    expect(t.effective.developer['repo.write']).toBe(2);
    expect(t.effective.pm['prod.read']).toBe(2);
    expect(t.projectLevels).toEqual([{ klass: 'prod.read', role: 'pm', level: 2 }]);
    expect(t.prodHosts).toMatchObject([{ host: '203.0.113.10', folders: ['/srv/orders'], services: ['orders-api'] }]);
    expect(t.listedHosts.map((x: any) => x.host)).toEqual(expect.arrayContaining(['api.github.com', '::1']));
    expect(t.rows.find((x: any) => x.klass === 'repo.delete')).toMatchObject({ range: [1, 1], allowAlwaysAllowed: false, irreversible: true });
    for (const body of [{ klass: 'unknown', role: 'pm', level: 3 }, { klass: 'unknown', role: 'pm', level: 3, projectId: p.id }, { klass: 'repo.delete', role: 'pm', level: 2, projectId: p.id }, { klass: 'local', role: 'pm', level: 1 }, { klass: 'no.such', role: 'pm', level: 1 }])
      expect((await post('/guard/levels', body)).status, JSON.stringify(body)).toBe(400);
    for (const klass of ['unknown', 'repo.delete', 'repo.deploy', 'prod.irreversible', 'ext.irreversible', 'local.irreversible', 'local'])
      expect((await post('/guard/allow-always', { klass, on: true })).status, klass).toBe(400);
    expect((await post('/guard/allow-always', { klass: 'repo.read', on: true })).status).toBe(200);
    expect((await post('/guard/prod-hosts', { projectId: p.id, host: 'bad host', folders: [] })).status).toBe(400);
    expect((await post('/guard/listed-hosts', { host: 'status.example.com' })).status).toBe(201);
    expect((await post('/guard/listed-hosts', { host: 'STATUS.example.com.' })).status).toBe(409);
  });

  it('a command is for review once, by its final row: the model\'s row when there is one', async () => {
    const { get, db, p, dasha } = await setup();
    const base = { toolUseId: null, command: '$DEMO_CMD arg', parts: [], decision: 'shadow', mode: 'current', agentId: dasha.id, role: 'developer', projectId: p.id, taskId: null, why: null, parserVersion: 'v', classesVersion: 1, sample: false };
    const at = (s: number) => new Date(Date.parse('2026-12-21T10:00:00.000Z') + s * 1000).toISOString();
    // both level 2: counted and listed once, by the model's row
    db.insert('guard_checks', { ...base, id: 'gc_p1', at: at(1), class: 'unknown', source: 'parser', checkId: null, level: 2 });
    db.insert('guard_checks', { ...base, id: 'gc_m1', at: at(2), class: 'unknown', source: 'model', checkId: 'gc_p1', level: 2 });
    // the model tightened to level 1: nothing for review
    db.insert('guard_checks', { ...base, id: 'gc_p2', at: at(3), class: 'unknown', source: 'parser', checkId: null, level: 2 });
    db.insert('guard_checks', { ...base, id: 'gc_m2', at: at(4), class: 'repo.delete', source: 'model', checkId: 'gc_p2', level: 1 });
    // a parser row with no model row stays for review
    db.insert('guard_checks', { ...base, id: 'gc_p3', at: at(5), class: 'unknown', source: 'parser', checkId: null, level: 2 });
    const r = (await get(`/guard?project=${p.id}&review=1&limit=100`)).json;
    expect(r.items.map((x: any) => x.id).sort()).toEqual(['gc_m1', 'gc_p3']);
    expect(r.flags.review).toBe(2);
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

describe('the stopped commands in the console', () => {
  afterEach(() => { vi.useRealTimers(); });
  async function cards() {
    const { gateFixture } = await import('./guard-fixture.js');
    const f = gateFixture();
    const app = createHttpApp(f.team, f.runtime); const token = ensureToken(f.team);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await app.request(`/api${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
      return { status: r.status, json: await r.json() as any };
    };
    return { ...f, call };
  }

  it('lists the open cards with the answers they offer; a press is checked again on the server', async () => {
    const f = await cards();
    f.classes.set('drop-branch old', 'repo.delete');
    await f.run('sync-cache --all', { description: 'обновляю кэш' }); await f.run('drop-branch old');
    const r = await f.call('GET', `/guard/cards?project=${f.p.id}`);
    expect(r.status).toBe(200);
    expect(r.json.mode).toBe('table');
    const [bulk, del] = ['repo.write.bulk', 'repo.delete'].map((k) => r.json.cards.find((c: any) => c.class === k));
    expect(bulk).toMatchObject({ agent: f.dev.alias, task: { id: f.task.id, title: 'Починить кэш' }, description: 'обновляю кэш', classBy: 'parser', options: { once: true, task: true, always: true, reject: true } });
    expect(del.options).toEqual({ once: true, task: false, always: false, reject: true });
    expect((await f.call('POST', `/guard/cards/${del.id}/press`, { action: 'always' })).status).toBe(400);
    expect((await f.call('POST', `/guard/cards/${del.id}/press`, { action: 'task' })).status).toBe(400);
    const ok = await f.call('POST', `/guard/cards/${bulk.id}/press`, { action: 'reject', comment: 'не сейчас' });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ status: 'rejected', comment: 'не сейчас', options: { once: false, task: false, always: false, reject: false } });
    expect((await f.call('POST', `/guard/cards/${bulk.id}/press`, { action: 'once' })).status).toBe(409);
    expect((await f.call('GET', `/guard/cards?project=${f.p.id}`)).json.cards).toHaveLength(1);
    expect((await f.call('GET', `/guard/cards?project=${f.p.id}&status=all`)).json.cards).toHaveLength(2);
    // the log row shows what became of the command
    const log = (await f.call('GET', `/guard?project=${f.p.id}`)).json.items;
    expect(log.map((x: any) => x.decision)).toEqual(['ask_owner', 'ask_owner']);
  });

  it('Explain stores the model\'s opinion apart; without a model it is 503', async () => {
    const f = await cards();
    await f.run('sync-cache --all');
    const id = f.cards()[0]!.id;
    f.team.guardCards.explainer = null;
    expect((await f.call('POST', `/guard/cards/${id}/explain`, {})).status).toBe(503);
    f.team.guardCards.explainer = { model: 'stub-model', explain: async () => 'Обновляет кэш.' };
    const r = await f.call('POST', `/guard/cards/${id}/explain`, {});
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: 'open', explanation: 'Обновляет кэш.', explainModel: 'stub-model', options: { once: true } });
  });

  it('the digest time: read with the class table, set as HH:MM, 400 otherwise', async () => {
    const f = await cards();
    expect((await f.call('GET', `/guard/table?project=${f.p.id}`)).json.digestAt).toBe('19:00');
    expect((await f.call('POST', '/guard/digest', { at: '07:30' })).json).toEqual({ ok: true, at: '07:30' });
    expect((await f.call('GET', `/guard/table?project=${f.p.id}`)).json.digestAt).toBe('07:30');
    expect((await f.call('POST', '/guard/digest', { at: '7.30' })).status).toBe(400);
  });
});
