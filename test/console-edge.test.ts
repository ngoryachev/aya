import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Db, PREVIEW, SCHEMA_STEPS, parseWrite } from '../src/db.js';
import { Changes, Idempotency, changeItems } from '../src/changes.js';
import { runArchive } from '../src/archive.js';
import { consoleApi } from '../src/console-api.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { PASS_TTL_MS, checkPass, consoleLink, issuePass } from '../src/login-pass.js';
import { createPersona, createProject } from '../src/seed.js';
import { OWNER } from '../src/team.js';
import { makeTeam } from './fakes.js';

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-edge-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

function http() {
  const c = makeTeam();
  const app = createHttpApp(c.team, c.runtime, { changesMs: 10 });
  const token = ensureToken(c.team);
  const call = async (method: string, p: string, body?: unknown, headers: Record<string, string> = {}, auth = true) => {
    const r = await app.request(`/api${p}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text(); let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: r.status, json, text, headers: r.headers };
  };
  return { ...c, app, token, call };
}

describe('write hook: what a statement says about the row', () => {
  it('reads the table, the id and the columns of the statements the service writes with', () => {
    expect(parseWrite('INSERT INTO contacts (agent_id, persona_id, status, created_at) VALUES (?,?,?,?) ON CONFLICT(agent_id, persona_id) DO UPDATE SET status = excluded.status', ['a1', 'p1', 'approved', 't']))
      .toEqual({ table: 'contacts', id: 'a1', cols: { agent_id: 'a1', persona_id: 'p1', status: 'approved', created_at: 't' } });
    expect(parseWrite('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?', ['done', 't', 't_1'])).toMatchObject({ table: 'tasks', id: 't_1' });
    // the parameters of SET are skipped when the WHERE is read
    expect(parseWrite('UPDATE wakeups SET status = ? WHERE agent_id = ? AND reason = ?', ['done', 'a1', 'owner_note']).cols).toEqual({ agent_id: 'a1', reason: 'owner_note' });
    expect(parseWrite('DELETE FROM task_deps WHERE task_id = ?', ['t_2'])).toEqual({ table: 'task_deps', id: null, cols: { task_id: 't_2' } });
    expect(parseWrite('  insert   into\n report_settled (event_id, by_kind) values (?, ?)', [7, 'owner'])).toMatchObject({ table: 'report_settled', id: '7' });
    // a bulk change names no row
    expect(parseWrite("UPDATE messages SET status = 'x'", [])).toEqual({ table: 'messages', id: null, cols: {} });
    // reads are not writes
    expect(parseWrite('SELECT * FROM tasks WHERE id = ?', ['x'])).toBeNull();
    // a statement on `main.<table>` (the archive's move) is a write of the working table; the archive's own table stays apart
    expect(parseWrite('DELETE FROM main.events WHERE id IN (?,?)', [1, 2])).toMatchObject({ table: 'events', id: null });
    expect(parseWrite('UPDATE main.tasks SET status = ? WHERE id = ?', ['done', 't_1'])).toMatchObject({ table: 'tasks', id: 't_1' });
    expect(parseWrite('INSERT OR IGNORE INTO archive.events (id, kind) SELECT id, kind FROM main.events WHERE id IN (?)', [1])).toMatchObject({ table: 'archive.events' });
  });

  it('tells about a write once per row and counts it under its table', () => {
    const c = makeTeam(); const seen: string[] = [];
    const off = c.db.onWrite((w) => seen.push(`${w.table}:${w.id}`));
    const before = c.db.rev(['settings:memory']);
    c.db.setSetting('memory', 'правило');
    expect(c.db.rev(['settings:memory'])).toBe(before + 1);
    expect(seen).toEqual(['settings:memory']);
    // a write moved to the archive is counted, but nobody is told
    c.db.quiet(() => c.db.setSetting('memory', 'другое'));
    expect(seen).toEqual(['settings:memory']); expect(c.db.rev(['settings:memory'])).toBe(before + 2);
    off();
  });
});

describe('changed: what the console is told', () => {
  it('says nothing about the service\'s own bookkeeping and names what the owner sees', () => {
    const c = makeTeam(); const p = createProject(c.team, { name: 'Учёт', goal: 'цель', executor: 'fake', start: false });
    const items = (key: string) => changeItems(c.team, { table: 'settings', id: key, cols: { key, value: '1' } });
    for (const k of ['learn.cursor', 'auth.token', 'tg.offset', 'owner_watch.cursor']) expect(items(k), k).toEqual([]);
    expect(items('memory')).toEqual([{ kind: 'meta', id: 'memory', projectId: null }]);
    expect(items('assignments.pinned')).toEqual([{ kind: 'assignment', id: null, projectId: null }]);
    // an event of the log is not an entity; a report of an agent is something the owner acts on
    expect(changeItems(c.team, { table: 'events', id: '1', cols: { type: 'task.updated', project_id: p.id } })).toEqual([]);
    expect(changeItems(c.team, { table: 'events', id: '2', cols: { type: 'agent.report', project_id: p.id } })).toEqual([{ kind: 'meta', id: 'reports', projectId: p.id }]);
    // a task's dependency is a change of the task, with the task's project
    const t = c.team.createTask({ projectId: p.id, title: 'Задача' }, OWNER);
    expect(changeItems(c.team, { table: 'task_deps', id: null, cols: { task_id: t.id } })).toEqual([{ kind: 'task', id: t.id, projectId: p.id }]);
  });

  it('a write inside a transaction that is rolled back costs at most a refetch, never a lost change', async () => {
    const c = makeTeam(); const ch = new Changes(c.team, 5); const got: any[] = []; ch.on((b) => got.push(b));
    const p = createProject(c.team, { name: 'Откат', goal: 'цель', executor: 'fake', start: false });
    await new Promise((r) => setTimeout(r, 30)); got.length = 0;
    const t = c.team.createTask({ projectId: p.id, title: 'До' }, OWNER);
    expect(() => c.db.tx(() => { c.db.update('tasks', t.id, { title: 'После' }); throw new Error('сбой'); })).toThrow('сбой');
    await new Promise((r) => setTimeout(r, 30));
    expect(c.team.task(t.id).title).toBe('До');
    expect(got.flatMap((b) => b.items)).toContainEqual({ kind: 'task', id: t.id, projectId: p.id });
    // rev only grows: a client that compares numbers never goes back
    const revs = got.map((b) => b.rev); expect([...revs].sort((a, b) => a - b)).toEqual(revs);
    ch.stop();
  });
});

describe('idempotency of actions', () => {
  it('forgets an answer after ten minutes and lets a failure of the server be tried again', async () => {
    let t = 0; const idem = new Idempotency(10 * 60_000, () => t);
    const res = { status: 200, contentType: 'application/json', body: new TextEncoder().encode('{"ok":true}').buffer as ArrayBuffer };
    const a = idem.enter('k1'); expect('finish' in a).toBe(true); if ('finish' in a) a.finish(res);
    const b = idem.enter('k1'); expect('wait' in b).toBe(true); if ('wait' in b) expect(await b.wait).toBe(res);
    t = 10 * 60_000 + 1;
    expect('finish' in idem.enter('k1')).toBe(true);   // gone after the TTL: a new request with the old id runs
    // a 500 is not kept: the copy that waited is told to try again, and the next try runs
    const f = idem.enter('k2'); const w = idem.enter('k2');
    if ('finish' in f) f.finish({ ...res, status: 500 });
    if ('wait' in w) expect(await w.wait).toBeNull();
    expect('finish' in idem.enter('k2')).toBe(true);
  });

  it('replays a refused action as refused, keeps ids of different actions apart, and ignores the id on reads', async () => {
    const { call, team } = http();
    const p = (await call('POST', '/projects', { name: 'Повтор', goal: 'цель', executor: 'fake', start: false })).json;
    const pm = team.pm(p.id)!; const ira = createPersona(team, { name: 'Ира' }); team.gateway.setContact(pm.id, ira.id, 'approved');
    const m1 = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Первый?' });
    const m2 = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Второй?' });
    const rid = { 'x-request-id': 'same-id' };
    expect((await call('POST', `/messages/${m1.id}/approve`, {}, rid)).status).toBe(200);
    // the same id on another path is another action
    const other = await call('POST', `/messages/${m2.id}/approve`, {}, rid);
    expect(other.status).toBe(200); expect(other.headers.get('x-replayed')).toBeNull();
    expect(team.gateway.message(m2.id).status).toBe('sent');
    // a refusal is the answer: sent again, it comes back from memory as the same refusal
    const bad1 = await call('POST', '/messages/nope/approve', {}, { 'x-request-id': 'bad' });
    const bad2 = await call('POST', '/messages/nope/approve', {}, { 'x-request-id': 'bad' });
    expect(bad1.status).toBeGreaterThanOrEqual(400); expect(bad2.status).toBe(bad1.status); expect(bad2.json).toEqual(bad1.json); expect(bad2.headers.get('x-replayed')).toBe('1');
    // reads go as they are
    const g = await call('GET', '/summary', undefined, rid);
    expect(g.status).toBe(200); expect(g.headers.get('x-replayed')).toBeNull();
  });

  it('keeps the replayed answer of an action compressed like the first one', async () => {
    const { app, token, call } = http();
    const body = JSON.stringify({ name: 'Сжатие', goal: 'цель '.repeat(400), executor: 'fake', start: false });
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'accept-encoding': 'gzip', 'x-request-id': 'proj-1' };
    const a = await app.request('/api/projects', { method: 'POST', headers, body });
    const b = await app.request('/api/projects', { method: 'POST', headers, body });
    expect(a.status).toBe(201); expect(b.status).toBe(201);
    const body2 = async (r: Response) => { const buf = Buffer.from(await r.arrayBuffer()); return JSON.parse((r.headers.get('content-encoding') === 'gzip' ? zlib.gunzipSync(buf) : buf).toString('utf8')); };
    expect(a.headers.get('content-encoding')).toBe('gzip'); expect(b.headers.get('content-encoding')).toBe('gzip');
    expect(b.headers.get('x-replayed')).toBe('1');
    const ja = await body2(a); const jb = await body2(b);
    expect(jb.id).toBe(ja.id);
    expect((await call('GET', '/meta')).json.projects.filter((x: any) => x.name === 'Сжатие')).toHaveLength(1);
  });
});

describe('read api edges', () => {
  it('answers 404 and 400 where it should, and the whole text only with the token', async () => {
    const { call, team } = http();
    const p = (await call('POST', '/projects', { name: 'Края', goal: 'цель', executor: 'fake', start: false })).json;
    expect((await call('GET', '/messages/nope/full')).status).toBe(404);
    expect((await call('GET', '/messages/nope')).status).toBe(404);
    expect((await call('GET', '/tasks/nope')).status).toBe(404);
    expect((await call('GET', '/decisions/nope')).status).toBe(404);
    expect((await call('GET', '/assignments/nope')).status).toBe(404);
    expect((await call('GET', `/decisions?project=${p.id}&section=nope`)).status).toBe(400);
    expect((await call('GET', `/messages?project=${p.id}&section=nope`)).status).toBe(400);
    // a cursor that means nothing starts the list from its beginning rather than failing
    const first = await call('GET', `/decisions?project=${p.id}&section=history&cursor=%%%`);
    expect(first.status).toBe(200);
    const pm = team.pm(p.id)!;
    team.gateway.reader = { read: async () => ({ text: 'ы'.repeat(PREVIEW + 1), calls: [] }) } as any;
    const r = await team.gateway.submitRead({ agentId: pm.id, request: 'прочитай', reason: 'нужно' });
    expect((await call('GET', `/messages/${r.result!.id}/full`, undefined, {}, false)).status).toBe(401);
    const full = await call('GET', `/messages/${r.result!.id}/full`);
    expect(full.status).toBe(200); expect(full.text.length).toBe(PREVIEW + 1);
  });

  it('keeps a read of exactly the preview length whole in the message, one more character goes apart', async () => {
    const c = makeTeam(); const p = createProject(c.team, { name: 'Граница', goal: 'цель', executor: 'fake', start: false }); const pm = c.team.pm(p.id)!;
    let text = 'a'.repeat(PREVIEW);
    c.team.gateway.reader = { read: async () => ({ text, calls: [] }) } as any;
    const exact = (await c.team.gateway.submitRead({ agentId: pm.id, request: 'r1', reason: 'x' })).result!;
    expect(c.team.gateway.message(exact.id).truncated).toBe(false);
    expect(c.db.query('SELECT 1 FROM read_bodies WHERE message_id = ?', exact.id)).toHaveLength(0);
    text = 'b'.repeat(PREVIEW + 1);
    const over = (await c.team.gateway.submitRead({ agentId: pm.id, request: 'r2', reason: 'x' })).result!;
    expect(c.team.gateway.message(over.id).truncated).toBe(true);
    expect(c.team.gateway.readText(over.id)).toBe(text);
    expect(c.team.gateway.readText(exact.id)).toBe('a'.repeat(PREVIEW));
  });

  it('lets the owner see the whole of a read that fits the preview in characters but not in UTF-16 units', async () => {
    const { call, team } = http();
    const p = (await call('POST', '/projects', { name: 'Смайлы', goal: 'цель', executor: 'fake', start: false })).json;
    const pm = team.pm(p.id)!;
    // 3995 plain characters and five emoji: 4000 characters (not cut, kept whole in the message), 4005 UTF-16 units
    const text = `${'a'.repeat(PREVIEW - 5)}😀😀😀😀😀`;
    team.gateway.reader = { read: async () => ({ text, calls: [] }) } as any;
    const r = await team.gateway.submitRead({ agentId: pm.id, request: 'прочитай', reason: 'нужно' });
    expect(team.gateway.message(r.result!.id).truncated).toBe(false);
    const one = (await call('GET', `/messages/${r.result!.id}`)).json;
    // either the message comes whole, or it points at the whole: the end of the read must be reachable
    const reachable = one.finalText === text || (typeof one.full === 'string' && (await call('GET', one.full.replace(/^\/api/, ''))).text === text);
    expect(reachable).toBe(true);
  });

  it('an ETag goes stale with every table the answer is built from', async () => {
    const { call, team } = http();
    const p = (await call('POST', '/projects', { name: 'Теги', goal: 'цель', executor: 'fake', start: false })).json;
    const lead = team.lead(p.id)!;
    const etag = async (u: string) => (await call('GET', u)).headers.get('etag')!;
    const still = async (u: string, tag: string) => (await call('GET', u, undefined, { 'if-none-match': tag })).status;
    // a gap the team reported changes the summary's counter
    let tag = await etag(`/summary?project=${p.id}`);
    expect(await still(`/summary?project=${p.id}`, tag)).toBe(304);
    team.reportGap(lead.id, { what: 'нет доступа к мониторингу', needed: 'доступ' });
    expect((await call('GET', `/summary?project=${p.id}`)).json.gaps).toBe(1);
    expect(await still(`/summary?project=${p.id}`, tag)).toBe(200);
    // the owner's own rules
    tag = await etag('/memory/global');
    team.db.setSetting('memory', 'всегда пиши по-русски');
    expect(await still('/memory/global', tag)).toBe(200);
    // a style lesson
    tag = await etag('/lessons');
    team.gateway.addLesson({ text: 'без канцелярита', scope: 'all' });
    expect(await still('/lessons', tag)).toBe(200);
  });
});

describe('migration and archive edges', () => {
  /** A database one step before read results moved out, with what `extra` inserts. */
  function oldDb(dir: string, rows: (raw: DatabaseSync) => void) {
    const CONSOLE = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE read_bodies'));
    const file = path.join(dir, 'aya.db'); const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    SCHEMA_STEPS.slice(0, CONSOLE).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    raw.prepare("INSERT INTO projects (id, name, policy, created_at) VALUES ('p1', 'Старый', '{}', ?)").run(new Date().toISOString());
    rows(raw); raw.close();
    return file;
  }
  const ins = (raw: DatabaseSync, id: string, direction: string, kind: string, draft: string, final: string | null) =>
    raw.prepare("INSERT INTO messages (id, project_id, direction, channel, agent_id, kind, thread_id, draft_text, final_text, status, created_at) VALUES (?, 'p1', ?, 'slack', 'a1', ?, 'req', ?, ?, 'received', ?)").run(id, direction, kind, draft, final, new Date().toISOString());

  it('moves only incoming reads over the preview, the boundary and a read without a final text included', () => {
    const dir = tmp();
    const file = oldDb(dir, (raw) => {
      ins(raw, 'exact', 'in', 'read', 'e'.repeat(PREVIEW), 'e'.repeat(PREVIEW));
      ins(raw, 'over', 'in', 'read', 'o'.repeat(PREVIEW + 1), 'o'.repeat(PREVIEW + 1));
      ins(raw, 'nofinal', 'in', 'read', 'n'.repeat(9000), null);
      ins(raw, 'outread', 'out', 'read', 'q'.repeat(9000), 'q'.repeat(9000));
      ins(raw, 'answer', 'in', 'answer', 'z'.repeat(9000), 'z'.repeat(9000));
    });
    const db = new Db(file);
    const row = (id: string) => db.query<{ d: number; f: number | null; t: number }>('SELECT length(draft_text) d, length(final_text) f, truncated t FROM messages WHERE id = ?', id)[0]!;
    expect(row('exact')).toEqual({ d: PREVIEW, f: PREVIEW, t: 0 });
    expect(row('over')).toEqual({ d: PREVIEW, f: PREVIEW, t: 1 });
    expect(row('nofinal')).toEqual({ d: PREVIEW, f: null, t: 1 });
    expect(row('outread')).toEqual({ d: 9000, f: 9000, t: 0 });
    expect(row('answer')).toEqual({ d: 9000, f: 9000, t: 0 });
    expect(db.query<{ id: string; n: number }>('SELECT message_id id, length(text) n FROM read_bodies ORDER BY message_id')).toEqual([{ id: 'nofinal', n: 9000 }, { id: 'over', n: PREVIEW + 1 }]);
    db.close();
  });

  it('leaves a fresh database without a copy and without a compaction', () => {
    const dir = tmp(); const db = new Db(path.join(dir, 'aya.db'));
    expect(db.opened).toEqual({ migrated: SCHEMA_STEPS.length, backup: null, vacuumed: false });
    expect(fs.existsSync(path.join(dir, 'aya.db.before-console'))).toBe(false);
    db.close();
  });

  it('archives nothing of the log while the learner has not read it, and keeps events of tasks in work', async () => {
    const c = makeTeam(); const { team, db } = c;
    const p = createProject(team, { name: 'Учитель', goal: 'цель', executor: 'fake', start: false }); const pm = team.pm(p.id)!;
    const verify = team.createTask({ projectId: p.id, title: 'На проверке' }, OWNER); team.setTaskStatus(verify.id, 'verify', OWNER);
    const gone = team.createTask({ projectId: p.id, title: 'Устарела' }, OWNER); team.setTaskStatus(gone.id, 'obsolete', OWNER);
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
    const ev = (taskId: string | null) => { const e = team.emit({ type: 'agent.tool', projectId: p.id, actor: { kind: 'agent', id: pm.id }, taskId, summary: 'x' }); db.run('UPDATE events SET ts = ? WHERE id = ?', old, e.id); return e.id; };
    const free = ev(null); const inWork = ev(verify.id); const ofObsolete = ev(gone.id);
    expect(db.setting('learn.cursor')).toBeNull();
    expect((await runArchive(db)).events).toBe(0);
    db.setSetting('learn.cursor', String(ofObsolete));
    await runArchive(db);
    const where = (id: number) => (db.query('SELECT 1 FROM main.events WHERE id = ?', id).length ? 'main' : db.query('SELECT 1 FROM archive.events WHERE id = ?', id).length ? 'archive' : 'nowhere');
    expect(where(free)).toBe('archive'); expect(where(inWork)).toBe('main'); expect(where(ofObsolete)).toBe('archive');
  });

  it('keeps every number of the console the same across an archive run in small portions', async () => {
    const c = makeTeam(); const { team, db, runtime } = c;
    const p = createProject(team, { name: 'Порции', goal: 'цель', executor: 'fake', start: false });
    const pm = team.pm(p.id)!; const lead = team.lead(p.id)!;
    for (let i = 0; i < 4; i++) { team.ownerNote(i % 2 ? pm.id : lead.id, `Поручение ${i}`); await runtime.settle(); team.wake(pm.id, 'owner_change', { what: `шаг ${i}` }); await runtime.settle(); }
    db.run('UPDATE agent_runs SET cost_usd = 0.25');
    const old = new Date(Date.now() - 120 * 86_400_000).toISOString();
    db.run('UPDATE wakeups SET created_at = ?, started_at = ?', old, old); db.run('UPDATE agent_runs SET started_at = ?', old);
    for (let i = 0; i < 25; i++) team.emit({ type: 'task.updated', projectId: p.id, actor: OWNER, summary: `владелец ${i}` });
    db.run("UPDATE events SET ts = ? WHERE actor_kind = 'owner'", old);
    db.setSetting('learn.cursor', String(db.query<{ m: number }>('SELECT MAX(id) m FROM events')[0]!.m));
    const api = consoleApi(team, runtime);
    const look = () => ({ summary: { ...api.summary(p.id) }, inbox: { ...api.inbox(p.id), waiting: undefined }, list: api.assignments(p.id).items.map((x) => [x.id, x.status, x.answer, x.costUsd]), state: api.metrics(p.id) });
    const before = look();
    const r = await runArchive(db, Date.now(), 1);
    expect(r.agentRuns + r.wakeups).toBeGreaterThan(0);
    expect(look()).toEqual(before);
  });
});

describe('a link from a notification', () => {
  it('lets a browser in for a day with a pass, without the console key, and the cookie is renewed in use', async () => {
    const { app, token, team } = http();
    const link = consoleLink(team, 'http://aya.test', 'decisions', 'prj_x');
    expect(link).not.toContain(token);
    expect(link).toMatch(/&project=prj_x#decisions$/);
    const pass = new URL(link).searchParams.get('p')!;
    const r = await app.request(`/?p=${pass}&project=prj_x`);
    expect(r.status).toBe(302);
    // the pass is taken off the address; the project stays for the page to open it
    expect(r.headers.get('location')).toBe('/?project=prj_x');
    const cookie = r.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`aya_token=${token}`);
    expect(cookie).toContain(`Max-Age=${60 * 60 * 24 * 30}`);
    // with that cookie the API answers
    expect((await app.request('/api/meta', { headers: { cookie: `aya_token=${token}` } })).status).toBe(200);
    // a page opened with the cookie moves its end on; the API and files do not set it again
    expect((await app.request('/', { headers: { cookie: `aya_token=${token}` } })).headers.get('set-cookie')).toContain('aya_token=');
    expect((await app.request('/api/meta', { headers: { cookie: `aya_token=${token}` } })).headers.get('set-cookie')).toBeNull();

    // a pass that ran out, or a made-up one, lets nothing in
    const old = issuePass(token, Date.now() - 2 * PASS_TTL_MS);
    expect(checkPass(token, old)).toBe(false);
    expect(checkPass(token, `${old.split('.')[0]}.forged`)).toBe(false);
    expect(checkPass('another-key', issuePass(token))).toBe(false);
    const late = await app.request(`/?p=${old}`);
    expect(late.status).toBe(302);
    expect(late.headers.get('set-cookie')).toBeNull();
  });
});
