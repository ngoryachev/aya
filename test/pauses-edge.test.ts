import { describe, expect, it, vi } from 'vitest';
import { makeTeam } from './fakes.js';
import { Team, OWNER } from '../src/team.js';
import { createProject } from '../src/seed.js';
import { JiraTracker } from '../src/jira.js';
import { MockTracker } from '../src/gateway.js';
import { addDays, localDay, PAUSE_FREE_SQL } from '../src/pauses.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { act, pauseButtons } from '../src/approvals.js';
import { callTool, TOOLS } from '../src/tools.js';
import type { Agent, Pause, TeamEvent } from '../src/types.js';

const today = () => localDay();
const at = (days: number, h: number, m = 0) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, m); };

function setup() {
  const c = makeTeam();
  const project = createProject(c.team, { name: 'Заказы', goal: 'Сервис заказов', executor: 'fake', repoPath: process.cwd(), start: false });
  const mk = (title: string, extra: { externalKey?: string; assigneeId?: string; projectId?: string } = {}) => c.team.createTask({ projectId: project.id, title, ...extra }, OWNER);
  const events = (type: string) => c.team.db.all<TeamEvent>('events', 'type = ? ORDER BY id', type);
  const col = (taskId: string) => c.team.db.query<{ r: string | null }>('SELECT paused_reason r FROM tasks WHERE id = ?', taskId)[0]!.r;
  const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
  const call = async (method: string, p: string, body?: unknown) => {
    const r = await app.request(`/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  return { ...c, project, P: project.id, mk, events, col, call };
}

function sprintJira(end: string) {
  const fetchFn = (async (url: string) => {
    const u = new URL(url);
    if (u.pathname === '/rest/api/3/field') return new Response(JSON.stringify([{ id: 'customfield_10020', schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } }]), { status: 200 });
    if (u.pathname.startsWith('/rest/api/3/issue/')) return new Response(JSON.stringify({ key: 'DEMO-1', fields: { customfield_10020: [{ state: 'closed', endDate: at(-30, 12).toISOString() }, { state: 'active', endDate: end }] } }), { status: 200 });
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return new JiraTracker({ baseUrl: 'https://jira.example.test', email: 'bot@example.test', token: 'x' }, fetchFn);
}

describe('pauses, edges: the rollback mirror', () => {
  it('the old column follows the task\'s own active pause: set, changed, lifted; a ticket pause is not mirrored', () => {
    const { team, P, mk, col } = setup();
    const t = mk('Задача', { externalKey: 'DEMO-2' });
    team.setPause(t.id, 'ждём', OWNER);
    expect(col(t.id)).toBe('ждём');
    team.setPause(t.id, 'ждём другого', OWNER);
    expect(col(t.id)).toBe('ждём другого');
    team.setPause(t.id, '', OWNER);
    expect(col(t.id)).toBeNull();
    team.pauses.setTicket(P, 'DEMO-2', 'тикет ждёт', OWNER);
    expect(team.task(t.id).pausedReason).toBe('тикет ждёт');
    expect(col(t.id)).toBeNull();
  });
});

describe('pauses, edges: the default date', () => {
  it('an active sprint whose end has already passed gives today, never a past day', async () => {
    const { team, mk } = setup();
    team.gateway.tracker = sprintJira(at(-2, 12).toISOString());
    const t = mk('По тикету', { externalKey: 'DEMO-1' });
    await team.pauses.pauseTask(t.id, 'ждём', OWNER);
    expect(team.pauses.forTask(team.task(t.id))).toMatchObject({ reviewOn: today(), reviewSource: 'sprint' });
  });

  it('a second set of an already paused task does not ask the tracker and keeps its date', async () => {
    const { team, mk } = setup();
    const t = mk('По тикету', { externalKey: 'DEMO-1' });
    team.setPause(t.id, 'ждём', OWNER, addDays(today(), 3));
    let asked = 0;
    team.gateway.tracker = Object.assign(sprintJira(at(1, 12).toISOString()), { activeSprintEnd: async () => { asked++; return null; } });
    await team.pauses.pauseTask(t.id, 'ждём другого', OWNER);
    expect(asked).toBe(0);
    expect(team.pauses.forTask(team.task(t.id))).toMatchObject({ reason: 'ждём другого', reviewOn: addDays(today(), 3) });
  });
});

describe('pauses, edges: scope of a ticket pause', () => {
  it('a ticket pause of one project leaves a task with the same key in another project free, in SQL too', () => {
    const { team, P, mk } = setup();
    const other = createProject(team, { name: 'Другой', goal: 'x', executor: 'fake', repoPath: process.cwd(), start: false });
    const here = mk('Здесь', { externalKey: 'DEMO-9' });
    const there = team.createTask({ projectId: other.id, title: 'Там', externalKey: 'demo-9' }, OWNER);
    team.pauses.setTicket(P, 'DEMO-9', 'ждём', OWNER);
    const free = (id: string) => team.db.query(`SELECT id FROM tasks WHERE id = ? AND ${PAUSE_FREE_SQL()}`, id).length === 1;
    expect(free(here.id)).toBe(false);
    expect(free(there.id)).toBe(true);
    expect(team.tasks(other.id).find((x) => x.id === there.id)!.pausedReason).toBeNull();
    expect(team.pauses.activeByTask(other.id).size).toBe(0);
    expect(team.toAssign(other.id).map((x) => x.id)).toContain(there.id);
  });

  it('lifting the ticket pause alone leaves the task\'s own pause on', () => {
    const { team, P, mk } = setup();
    const t = mk('По тикету', { externalKey: 'DEMO-3' });
    const tk = team.pauses.setTicket(P, 'DEMO-3', 'тикет ждёт', OWNER).pause;
    team.setPause(t.id, 'своя', OWNER);
    team.pauses.lift(tk.id, OWNER);
    expect(team.task(t.id).pausedReason).toBe('своя');
  });
});

describe('pauses, edges: the console', () => {
  it('rejects an impossible or past date, a bad key, an unknown project, and creates nothing then', async () => {
    const { call, P, mk, team } = setup();
    const t = mk('Задача');
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: 'ждём', pauseReviewOn: '2026-02-30' })).status).toBe(400);
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: 'ждём', pauseReviewOn: addDays(today(), -1) })).status).toBe(400);
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: 'ждём', pauseReviewOn: '28.12.2026' })).status).toBe(400);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect((await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-1', reason: 'x', reviewOn: addDays(today(), -1) })).status).toBe(400);
    expect((await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO 1', reason: 'x' })).status).toBe(400);
    expect((await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-1', reason: '   ' })).status).toBe(400);
    expect((await call('POST', '/pauses', { projectId: 'p_nope', trackerKey: 'DEMO-1', reason: 'x' })).status).toBe(404);
    expect(team.db.all<Pause>('pauses', '1=1')).toHaveLength(0);
    expect((await call('POST', '/pauses/ps_nope/lift', {})).status).toBe(404);
    expect((await call('POST', '/pauses/ps_nope/extend', { reviewOn: today() })).status).toBe(404);
  });

  it('a ticket key in another case is the same ticket: 201 then 200 with the same pause', async () => {
    const { call, P } = setup();
    const a = await call('POST', '/pauses', { projectId: P, trackerKey: ' demo-11 ', reason: 'ждём' });
    expect(a.status).toBe(201);
    expect(a.json.target).toMatchObject({ kind: 'ticket', key: 'DEMO-11' });
    const b = await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-11', reason: 'ждём дольше' });
    expect(b.status).toBe(200);
    expect(b.json).toMatchObject({ id: a.json.id, reason: 'ждём дольше' });
    const list = await call('GET', `/pauses?project=${P}&status=all`);
    expect(list.json.pauses).toHaveLength(1);
  });

  it('the review time: a bad one is 400, the answer is {ok, at}', async () => {
    const { call } = setup();
    expect((await call('POST', '/pauses/review-at', { at: '25:00' })).status).toBe(400);
    expect((await call('POST', '/pauses/review-at', { at: '9:30' })).status).toBe(400);
    expect((await call('POST', '/pauses/review-at', { at: '07:15' })).json).toEqual({ ok: true, at: '07:15' });
    expect((await call('POST', '/pauses/review-at', { at: null })).json).toEqual({ ok: true, at: '10:00' });
  });
});

describe('pauses, edges: the daily review', () => {
  it('a pause that comes due after the day\'s message waits for the next day; a lifted one never comes', async () => {
    const { team, mk } = setup();
    const a = mk('Первая'); const b = mk('Вторая'); const c = mk('Третья');
    team.setPause(a.id, 'ждём А', OWNER, today());
    expect(await team.pauseReview.tick(at(0, 10))).toBe(1);
    team.setPause(b.id, 'ждём Б', OWNER, today());
    team.setPause(c.id, 'ждём В', OWNER, today());
    expect(await team.pauseReview.tick(at(0, 11))).toBe(0);
    team.setPause(c.id, '', OWNER);
    // the next day: both still active ones, the lifted one not
    team.db.run('UPDATE pauses SET last_reminded_on = ? WHERE last_reminded_on = ?', addDays(today(), -1), today());
    expect(await team.pauseReview.tick(at(0, 10, 5))).toBe(1);
    const last = team.db.all<TeamEvent>('events', "type = 'pause.review_due' ORDER BY id").at(-1)!;
    const p = last.payload as { pauseIds: string[]; text: string; day: string };
    expect(p.pauseIds).toHaveLength(2);
    expect(p.text).toContain('«Первая»'); expect(p.text).toContain('«Вторая»'); expect(p.text).not.toContain('«Третья»');
    expect(Object.keys(p).sort()).toEqual(['day', 'pauseIds', 'text']);
  });

  it('a task\'s news since the pause is read from the archive too', async () => {
    const { team, mk } = setup();
    const t = mk('Архивная');
    team.setPause(t.id, 'ждём', OWNER, today());
    const ps = team.pauses.forTask(team.task(t.id))!;
    team.db.update('pauses', ps.id, { pausedAt: new Date(Date.now() - 3_600_000).toISOString() });
    team.updateTask(t.id, { description: 'Уточнили постановку' }, OWNER);
    const cols = team.db.columns('events').join(', ');
    team.db.run(`INSERT INTO archive.events (${cols}) SELECT ${cols} FROM main.events WHERE task_id = ?`, t.id);
    team.db.run('DELETE FROM main.events WHERE task_id = ?', t.id);
    expect(await team.pauseReview.tick(at(0, 10))).toBe(1);
    const text = (team.db.all<TeamEvent>('events', "type = 'pause.review_due'")[0]!.payload as { text: string }).text;
    expect(text).toMatch(/Что нового с начала паузы: (?!ничего)/);
  });

  it('a ticket comment is cut to about 200 characters in the message', async () => {
    const { team, P } = setup();
    (team.gateway.tracker as MockTracker).create({ key: 'DEMO-7', project: 'DEMO', title: 'Тикет' });
    const kp = team.pauses.setTicket(P, 'DEMO-7', 'ждём', OWNER, today()).pause;
    team.db.update('pauses', kp.id, { pausedAt: new Date(Date.now() - 3_600_000).toISOString() });
    await team.gateway.tracker.update('DEMO-7', { comment: `${'я'.repeat(1000)}КОНЕЦ`, author: 'Анна' });
    expect(await team.pauseReview.tick(at(0, 10))).toBe(1);
    const text = (team.db.all<TeamEvent>('events', "type = 'pause.review_due'")[0]!.payload as { text: string }).text;
    expect(text).not.toContain('КОНЕЦ');
    expect(text).not.toContain('я'.repeat(260));
  });
});

describe('pauses, edges: buttons', () => {
  it('callback data fit Telegram\'s 64 bytes; a 0-day or unknown press changes nothing', async () => {
    const { team, mk } = setup();
    const t = mk('Задача');
    team.setPause(t.id, 'ждём', OWNER, today());
    await team.pauseReview.tick(at(0, 10));
    const id = team.pauses.forTask(team.task(t.id))!.id;
    const D = today().replace(/-/g, '');
    const rows = pauseButtons(team, [id], today());
    expect(rows).toHaveLength(1);
    for (const b of rows.flat()) expect(Buffer.byteLength(b.data, 'utf8')).toBeLessThanOrEqual(64);
    expect((await act(team, `px:${id}:0:${D}`)).line).toBeNull();
    expect(team.pauses.get(id).reviewOn).toBe(today());
    // the old format, without the card's day, is not a pause press: nothing is lifted
    await act(team, `pl:${id}`);
    expect(team.pauses.get(id).status).toBe('active');
    const r = await act(team, `pl:${id}:${D}`);
    expect(r.line).toContain('Пауза снята');
    expect(r.buttons ?? []).toHaveLength(0);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect((await act(team, `px:${id}:7:${D}`)).line).toContain('Уже не ждёт');
  });

  it('a press on a card whose review event was moved to the archive keeps that card\'s buttons', async () => {
    const { team, mk } = setup();
    const a = mk('Первая'); const b = mk('Вторая');
    team.setPause(a.id, 'раз', OWNER, today()); team.setPause(b.id, 'два', OWNER, today());
    await team.pauseReview.tick(at(0, 10));
    const pa = team.pauses.forTask(team.task(a.id))!; const pb = team.pauses.forTask(team.task(b.id))!;
    const cols = 'id, ts, project_id, type, actor_kind, actor_id, task_id, decision_id, summary, payload';
    team.db.run(`INSERT INTO archive.events (${cols}) SELECT ${cols} FROM main.events WHERE type = 'pause.review_due'`);
    team.db.run("DELETE FROM main.events WHERE type = 'pause.review_due'");
    const D = today().replace(/-/g, '');
    const listed = (team.db.query<{ payload: string }>("SELECT payload FROM archive.events WHERE type = 'pause.review_due'")[0]!.payload);
    const order = (JSON.parse(listed) as { pauseIds: string[] }).pauseIds;
    expect([...order].sort()).toEqual([pa.id, pb.id].sort());
    const first = order[0]!; const title = first === pa.id ? 'Первая' : 'Вторая';
    const r = await act(team, `pl:${first}:${D}`);
    expect(r.line).toBe(`▶ Пауза снята: «${title}»`);
    expect(r.buttons?.map((row) => row[0]!.data)).toEqual([`pl:${order[1]}:${D}`]);
    expect(r.buttons?.map((row) => row[0]!.text)).toEqual(['▶ Снять №2']);
  });

  it('buttons skip pauses of the card that were extended past today or are unknown, keeping the others\' numbers', () => {
    const { team, mk } = setup();
    const a = mk('Первая'); const b = mk('Вторая');
    team.setPause(a.id, 'раз', OWNER, today()); team.setPause(b.id, 'два', OWNER, today());
    const pa = team.pauses.forTask(team.task(a.id))!; const pb = team.pauses.forTask(team.task(b.id))!;
    team.pauses.extend(pa.id, addDays(today(), 3), OWNER);
    const rows = pauseButtons(team, [pa.id, 'ps_nosuchpause', pb.id], today());
    expect(rows.map((r) => r[0]!.text)).toEqual(['▶ Снять №3']);
  });
});

describe('pauses, edges: repeats and the day in the ETag', () => {
  it('a task whose ticket is paused for the same reason gets no pause of its own; another reason or a date makes one', () => {
    const { team, P, mk, events } = setup();
    const t = mk('С тикетом', { externalKey: 'demo-3' });
    team.pauses.setTicket(P, 'DEMO-3', 'ждём заказчика', OWNER);
    const before = events('task.paused').length;
    expect(team.setPause(t.id, '  ждём заказчика ', OWNER).pausedReason).toBe('ждём заказчика');
    expect(team.db.all<Pause>('pauses', "task_id = ? AND status = 'active'", t.id)).toHaveLength(0);
    expect(events('task.paused')).toHaveLength(before);
    team.setPause(t.id, 'другая причина', OWNER);
    expect(team.db.all<Pause>('pauses', "task_id = ? AND status = 'active'", t.id)).toHaveLength(1);
    expect(team.task(t.id).pausedReason).toBe('другая причина');
    const u = mk('Вторая с тикетом', { externalKey: 'DEMO-3' });
    team.setPause(u.id, 'ждём заказчика', OWNER, addDays(today(), 2));
    expect(team.pauses.forTask(team.task(u.id))!.taskId).toBe(u.id);
  });

  it('POST /api/pauses: a repeat with the same reason and date wakes nobody again; an unknown project is 404 before the tracker', async () => {
    const { team, P, call } = setup();
    let fetched = 0;
    team.gateway.tracker = new JiraTracker({ baseUrl: 'https://jira.example.test', email: 'bot@example.test', token: 'x' }, (async () => { fetched++; return new Response('[]', { status: 200 }); }) as unknown as typeof fetch);
    const r0 = await call('POST', '/pauses', { projectId: 'p_nosuch', trackerKey: 'DEMO-5', reason: 'x' });
    expect(r0.status).toBe(404);
    expect(fetched).toBe(0);
    const day = addDays(today(), 4);
    const r1 = await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-5', reason: 'ждём', reviewOn: day });
    expect(r1.status).toBe(201);
    const told = () => team.db.all('wakeups', "reason = 'owner_change'").length;
    const n1 = told();
    expect(n1).toBeGreaterThan(0);
    team.db.run("UPDATE wakeups SET status = 'done'");   // the PM has read it
    const r2 = await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-5', reason: 'ждём', reviewOn: day });
    expect(r2.status).toBe(200);
    expect(told()).toBe(n1);
    // a new date is a change: the PM hears of it
    const r3 = await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-5', reason: 'ждём', reviewOn: addDays(day, 1) });
    expect(r3.status).toBe(200);
    expect(told()).toBe(n1 + 1);
    expect(team.db.all('pause_extensions', '1=1')).toHaveLength(1);
  });

  it('GET /api/pauses: the ETag changes with the day, so a due pause is not hidden behind a 304 after midnight', async () => {
    const { team, P, mk } = setup();
    const t = mk('Задача'); team.setPause(t.id, 'ждём', OWNER, addDays(today(), 1));
    const app = createHttpApp(team, setup().runtime);
    const token = ensureToken(team);
    const get = (etag?: string) => app.request(`/api/pauses?project=${P}`, { headers: { authorization: `Bearer ${token}`, ...(etag ? { 'if-none-match': etag } : {}) } });
    const r1 = await get(); const etag = r1.headers.get('etag')!;
    expect((await r1.json() as any).pauses[0].due).toBe(false);
    expect((await get(etag)).status).toBe(304);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(at(1, 9));
      const r2 = await get(etag);
      expect(r2.status).toBe(200);
      expect((await r2.json() as any).pauses[0].due).toBe(true);
    } finally { vi.useRealTimers(); }
  });
});

describe('pauses, edges: tools', () => {
  it('ticket_pause refuses a blank reason and a bad key; pause_extend refuses a past date', async () => {
    const { team, P, mk } = setup();
    const pm = team.pm(P)! as Agent;
    const call = (name: string, args: Record<string, unknown>) => callTool(TOOLS.find((t) => t.name === name)!, { team, agent: pm }, args);
    const r1 = await call('ticket_pause', { key: 'DEMO-1', reason: '   ' });
    expect(r1.isError).toBe(true);
    const r2 = await call('ticket_pause', { key: 'не ключ', reason: 'x' });
    expect(r2.isError).toBe(true);
    expect(team.db.all<Pause>('pauses', '1=1')).toHaveLength(0);
    const t = mk('Задача'); team.setPause(t.id, 'ждём', OWNER);
    const id = team.pauses.forTask(team.task(t.id))!.id;
    const r3 = await call('pause_extend', { pause_id: id, review_on: addDays(today(), -1) });
    expect(r3.isError).toBe(true);
    // the paused_reason of task_update behaves as before: an empty string lifts
    const r4 = await call('task_update', { task_id: t.id, paused_reason: '' });
    expect(r4.isError).toBeFalsy();
    expect(team.task(t.id).pausedReason).toBeNull();
    expect(team).toBeInstanceOf(Team);
  });
});
