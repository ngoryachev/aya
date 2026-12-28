import { describe, expect, it } from 'vitest';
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
    const P = team.task(t.id).projectId;
    const rows = pauseButtons(team, P, today());
    expect(rows).toHaveLength(1);
    for (const b of rows.flat()) expect(Buffer.byteLength(b.data, 'utf8')).toBeLessThanOrEqual(64);
    const id = team.pauses.forTask(team.task(t.id))!.id;
    expect((await act(team, `px:${id}:0`)).line).toBeNull();
    expect(team.pauses.get(id).reviewOn).toBe(today());
    const r = await act(team, `pl:${id}`);
    expect(r.line).toContain('Пауза снята');
    expect(r.buttons ?? []).toHaveLength(0);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect((await act(team, `px:${id}:7`)).line).toContain('Уже не ждёт');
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
