import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeTeam } from './fakes.js';
import { Db, SCHEMA_STEPS } from '../src/db.js';
import { Team, OWNER } from '../src/team.js';
import { createProject } from '../src/seed.js';
import { JiraTracker } from '../src/jira.js';
import { MockTracker, type Tracker } from '../src/gateway.js';
import { addDays, localDay, PAUSE_FREE_SQL } from '../src/pauses.js';
import { callTool, TOOLS } from '../src/tools.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { OwnerNotifier } from '../src/notify.js';
import { act, type Button } from '../src/approvals.js';
import { ownerAction, type BotApi } from '../src/bots.js';
import type { Agent, Pause, Task, TeamEvent } from '../src/types.js';
import { FakeExecutor } from './fakes.js';

const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const today = () => localDay();
/** A moment of a server-local day, `days` from today. */
const at = (days: number, h: number, m = 0) => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, h, m); };
/** The ISO moment of noon of a local day `days` from today: what Jira gives as a sprint's end. */
const noonIso = (days: number) => at(days, 12).toISOString();

function setup() {
  const c = makeTeam();
  const project = createProject(c.team, { name: 'Заказы', goal: 'Сервис заказов', executor: 'fake', repoPath: process.cwd(), start: false });
  const pm = c.team.pm(project.id)!; const lead = c.team.lead(project.id)!; const dev = c.team.agentsByRole(project.id, 'developer')[0]!;
  const mk = (title: string, extra: { externalKey?: string; assigneeId?: string } = {}) => c.team.createTask({ projectId: project.id, title, ...extra }, OWNER);
  const events = (type: string) => c.team.db.all<TeamEvent>('events', 'type = ? ORDER BY id', type);
  return { ...c, project, P: project.id, pm, lead, dev, mk, events };
}

/** A Jira whose issues are in a sprint that ends at `end` (null: no active sprint); `field`: whether it has a sprint field. */
function stubJira(opts: { end?: string | null; field?: boolean; hang?: boolean; throws?: boolean } = {}) {
  const calls: string[] = [];
  const fetchFn = (async (url: string) => {
    const u = new URL(url); calls.push(u.pathname + u.search);
    if (opts.throws) throw new Error('сеть недоступна');
    if (opts.hang) return new Promise(() => {});
    if (u.pathname === '/rest/api/3/field') return new Response(JSON.stringify([{ id: 'summary', schema: {} }, ...(opts.field === false ? [] : [{ id: 'customfield_10020', schema: { custom: 'com.pyxis.greenhopper.jira:gh-sprint' } }])]), { status: 200 });
    if (u.pathname.startsWith('/rest/api/3/issue/')) return new Response(JSON.stringify({ key: 'DEMO-1', fields: { customfield_10020: opts.end ? [{ state: 'active', endDate: opts.end }] : [] } }), { status: 200 });
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { tracker: new JiraTracker({ baseUrl: 'https://jira.example.test', email: 'bot@example.test', token: 'x' }, fetchFn), calls };
}

const tool = (team: Team, agent: Agent) => async (name: string, args: Record<string, unknown>) => {
  const r = await callTool(TOOLS.find((t) => t.name === name)!, { team, agent }, args);
  let json: any = null; try { json = JSON.parse(r.text); } catch { /* text */ }
  return { ...r, json };
};

describe('pauses: migration of the old column', () => {
  it('moves every non-empty paused_reason into an active pause due for review today, and keeps the column', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-pauses-')); dirs.push(dir);
    const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const step = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE pauses'));
    expect(step).toBe(SCHEMA_STEPS.length - 1);
    SCHEMA_STEPS.slice(0, step).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    const ins = raw.prepare("INSERT INTO tasks (id, project_id, title, created_by, paused_reason, created_at, updated_at) VALUES (?, 'p1', ?, 'owner', ?, '2026-11-01T08:00:00.000Z', ?)");
    ins.run('t_x', 'С паузой', 'x', '2026-12-20T10:00:00.000Z');
    ins.run('t_agent', 'Пауза от агента', '  ждать  ', '2026-12-21T10:00:00.000Z');
    ins.run('t_blank', 'Пробелы', '  ', '2026-12-20T10:00:00.000Z');
    ins.run('t_null', 'Без паузы', null, '2026-12-20T10:00:00.000Z');
    // the last task.paused of t_agent was an agent's, an earlier one the owner's; t_x has none (its events went to the archive)
    const ev = raw.prepare("INSERT INTO events (ts, project_id, type, actor_kind, actor_id, task_id, summary, payload) VALUES (?, 'p1', ?, ?, ?, 't_agent', '', '{}')");
    ev.run('2026-12-01T09:00:00.000Z', 'task.paused', 'owner', null);
    ev.run('2026-12-02T09:00:00.000Z', 'task.paused', 'agent', 'a_pm');
    ev.run('2026-12-03T09:00:00.000Z', 'task.updated', 'owner', null);
    raw.close();

    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: 1 });
    const pauses = db.all<Pause>('pauses', '1=1 ORDER BY task_id');
    expect(pauses.map((p) => p.taskId)).toEqual(['t_agent', 't_x']);
    expect(pauses[0]).toMatchObject({ projectId: 'p1', trackerKey: null, reason: 'ждать', pausedBy: 'agent:a_pm', pausedAt: '2026-12-02T09:00:00.000Z', reviewOn: today(), reviewSource: 'migration', status: 'active', lastRemindedOn: null });
    expect(pauses[1]).toMatchObject({ reason: 'x', pausedBy: 'owner', pausedAt: '2026-12-20T10:00:00.000Z', reviewOn: today(), reviewSource: 'migration', status: 'active' });
    expect(pauses[0]!.id).toMatch(/^ps_[0-9a-f]{10}$/);
    // the column is still there for a rollback, but a raw row does not carry it
    expect(db.columns('tasks')).toContain('paused_reason');
    expect(db.query<{ r: string }>("SELECT paused_reason r FROM tasks WHERE id = 't_x'")[0]!.r).toBe('x');
    expect(db.get<Task>('tasks', 't_x')).not.toHaveProperty('pausedReason');
    // and the team sees the moved pause
    const team = new Team({ db, executors: { fake: new FakeExecutor() } });
    expect(team.task('t_x').pausedReason).toBe('x');
    expect(team.task('t_blank').pausedReason).toBeNull();
    db.close();
  });

  it('the table refuses a pause without a target or with two, an unknown status or source, and a second active pause of a target', () => {
    const { db, P, mk } = setup();
    const t = mk('Задача');
    const ins = (o: Record<string, unknown>) => () => db.insert('pauses', { id: `ps_${Math.random().toString(36).slice(2, 12)}`, projectId: P, taskId: null, trackerKey: null, reason: 'x', pausedBy: 'owner', pausedAt: new Date().toISOString(), reviewOn: today(), reviewSource: 'owner', status: 'active', ...o });
    expect(ins({})).toThrow(/CHECK/);
    expect(ins({ taskId: t.id, trackerKey: 'DEMO-1' })).toThrow(/CHECK/);
    expect(ins({ taskId: t.id, status: 'paused' })).toThrow(/CHECK/);
    expect(ins({ taskId: t.id, reviewSource: 'guess' })).toThrow(/CHECK/);
    ins({ taskId: t.id })();
    expect(ins({ taskId: t.id })).toThrow(/UNIQUE/);
    ins({ trackerKey: 'DEMO-1' })();
    expect(ins({ trackerKey: 'DEMO-1' })).toThrow(/UNIQUE/);
    ins({ taskId: t.id, status: 'lifted' })();   // a lifted one is history, not a second active pause
  });
});

describe('pauses: the default review date', () => {
  it('an internal task gets +7 days; a task with a ticket key the end of its active sprint when earlier', async () => {
    const { team, mk } = setup();
    const internal = mk('Своя');
    await team.pauses.pauseTask(internal.id, 'подождать', OWNER);
    expect(team.pauses.forTask(team.task(internal.id))).toMatchObject({ reviewOn: addDays(today(), 7), reviewSource: 'default' });

    const soon = stubJira({ end: noonIso(3) }); team.gateway.tracker = soon.tracker;
    const t = mk('Из трекера', { externalKey: 'DEMO-1' });
    await team.pauses.pauseTask(t.id, 'ждём ответа', OWNER);
    expect(team.pauses.forTask(team.task(t.id))).toMatchObject({ reviewOn: addDays(today(), 3), reviewSource: 'sprint' });
    expect(soon.calls).toEqual(['/rest/api/3/field', '/rest/api/3/issue/DEMO-1?fields=customfield_10020']);

    // the field list is asked for once per tracker
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual({ on: addDays(today(), 3), source: 'sprint' });
    expect(soon.calls.filter((x) => x === '/rest/api/3/field')).toHaveLength(1);
  });

  it('a later sprint end, no sprint field, an error, the mock tracker: +7 without an error; an explicit date asks nothing', async () => {
    const { team } = setup();
    const week = { on: addDays(today(), 7), source: 'default' };
    team.gateway.tracker = stubJira({ end: noonIso(20) }).tracker;
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual(week);
    const nofield = stubJira({ field: false }); team.gateway.tracker = nofield.tracker;
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual(week);
    expect(nofield.calls).toEqual(['/rest/api/3/field']);
    team.gateway.tracker = stubJira({ end: null }).tracker;
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual(week);
    team.gateway.tracker = stubJira({ throws: true }).tracker;
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual(week);
    team.gateway.tracker = new MockTracker(team);
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual(week);
    // a sprint that ended already does not take the date into the past
    team.gateway.tracker = stubJira({ end: noonIso(-2) }).tracker;
    expect(await team.pauses.defaultReviewOn('DEMO-1')).toEqual({ on: today(), source: 'sprint' });

    const named = stubJira({ end: noonIso(3) }); team.gateway.tracker = named.tracker;
    const t = team.createTask({ projectId: team.db.all<{ id: string }>('projects')[0]!.id, title: 'С датой', externalKey: 'DEMO-1' }, OWNER);
    await team.pauses.pauseTask(t.id, 'подождать', OWNER, addDays(today(), 10));
    expect(team.pauses.forTask(team.task(t.id))).toMatchObject({ reviewOn: addDays(today(), 10), reviewSource: 'owner' });
    expect(named.calls).toEqual([]);
  });

  it('a tracker that never answers: +7 once the lookup times out', async () => {
    const { team } = setup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    team.gateway.tracker = stubJira({ hang: true }).tracker;
    const r = team.pauses.defaultReviewOn('DEMO-1');
    await vi.advanceTimersByTimeAsync(team.pauses.lookupMs + 10);
    expect(await r).toEqual({ on: addDays(today(), 7), source: 'default' });
  });
});

describe('pauses: the model', () => {
  it('one active pause per task: the same reason changes nothing, another one updates it in place, a date extends it', () => {
    const { team, mk, events } = setup();
    const t = mk('Задача');
    team.setPause(t.id, 'подождать', OWNER);
    const p = team.pauses.forTask(team.task(t.id))!;
    team.setPause(t.id, '  подождать ', OWNER);
    expect(events('task.paused')).toHaveLength(1);
    team.setPause(t.id, 'до января', OWNER);
    expect(team.db.all<Pause>('pauses', 'task_id = ?', t.id)).toHaveLength(1);
    expect(team.pauses.get(p.id)).toMatchObject({ reason: 'до января', pausedAt: p.pausedAt, status: 'active' });
    expect(events('task.paused').map((e) => e.payload)).toEqual([
      { reason: 'подождать', pauseId: p.id, reviewOn: addDays(today(), 7), reviewSource: 'default' },
      { reason: 'до января', pauseId: p.id, reviewOn: addDays(today(), 7), reviewSource: 'default' },
    ]);
    // the old column mirrors the task's own pause, for a rollback
    expect(team.db.query<{ r: string | null }>('SELECT paused_reason r FROM tasks WHERE id = ?', t.id)[0]!.r).toBe('до января');
    team.setPause(t.id, 'до января', OWNER, addDays(today(), 30));
    expect(team.pauses.get(p.id).reviewOn).toBe(addDays(today(), 30));
    expect(team.db.all('pause_extensions', 'pause_id = ?', p.id)).toHaveLength(1);
    team.setPause(t.id, null, OWNER);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect(events('task.resumed').map((e) => e.payload)).toEqual([{ reason: null, pauseId: p.id, reviewOn: addDays(today(), 30), reviewSource: 'default' }]);
    expect(team.db.query<{ r: string | null }>('SELECT paused_reason r FROM tasks WHERE id = ?', t.id)[0]!.r).toBeNull();
    // a new pause after a lifted one is a new row
    team.setPause(t.id, 'снова', OWNER);
    expect(team.db.all<Pause>('pauses', 'task_id = ?', t.id).map((x) => x.status).sort()).toEqual(['active', 'lifted']);
  });

  it('writing the old column directly changes nothing', () => {
    const { team, P, mk } = setup();
    const t = mk('Задача');
    team.db.run('UPDATE tasks SET paused_reason = ? WHERE id = ?', 'тайком', t.id);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect(team.toAssign(P).map((x) => x.id)).toContain(t.id);
    expect(team.db.query(`SELECT id FROM tasks WHERE id = ? AND ${PAUSE_FREE_SQL()}`, t.id)).toHaveLength(1);
  });

  it('a ticket pause pauses every task of the project with that key, for every reader', async () => {
    const { team, P, mk, dev, lead, events, executor } = setup();
    const covered = mk('По тикету', { externalKey: ' demo-7 ', assigneeId: dev.id });
    const other = mk('Другая', { externalKey: 'DEMO-8' });
    const own = createProject(team, { name: 'Чужой', goal: 'x', executor: 'fake', repoPath: process.cwd(), start: false });
    const elsewhere = team.createTask({ projectId: own.id, title: 'В другом проекте', externalKey: 'DEMO-7' }, OWNER);
    const { pause, created } = team.pauses.setTicket(P, 'demo-7 ', 'ждём заказчика', OWNER);
    expect(created).toBe(true);
    expect(pause).toMatchObject({ trackerKey: 'DEMO-7', taskId: null, reviewSource: 'default' });
    expect(events('ticket.paused')[0]).toMatchObject({ taskId: null, projectId: P, payload: { pauseId: pause.id, trackerKey: 'DEMO-7', reason: 'ждём заказчика', reviewOn: addDays(today(), 7), reviewSource: 'default' } });
    // the key is the same written in any case: the same ticket again updates the active pause
    expect(team.pauses.setTicket(P, 'DEMO-7', 'ждём заказчика до января', OWNER)).toMatchObject({ created: false, pause: { id: pause.id, reason: 'ждём заказчика до января' } });
    expect(() => team.pauses.setTicket(P, 'нет ключа', 'x', OWNER)).toThrow('не похоже на ключ');

    expect(team.task(covered.id).pausedReason).toBe('ждём заказчика до января');
    expect(team.task(other.id).pausedReason).toBeNull();
    expect(team.task(elsewhere.id).pausedReason).toBeNull();
    expect(team.toAssign(P).map((x) => x.id)).not.toContain(covered.id);
    // nobody nudges it
    team.db.run("UPDATE events SET ts = '2026-01-01T00:00:00.000Z' WHERE task_id = ?", covered.id);
    expect(team.nudgeStalled(0, 0).map((x) => x.id)).not.toContain(covered.id);
    // the executor refuses to start it or review on it
    team.db.update('tasks', covered.id, { intake: { ready: true, gaps: [], at: new Date().toISOString() } });
    await expect(team.exec.start(covered.id, dev.id, 'сделай')).rejects.toThrow('на паузе у владельца: ждём заказчика до января');
    await expect(team.exec.review(covered.id, dev.id, { prNumber: 5 })).rejects.toThrow('на паузе у владельца');
    expect(executor.tasks.size).toBe(0);
    // the agent's view and the widget
    const view = (await tool(team, lead)('task_get', { task_id: covered.id })).json;
    expect(view).toMatchObject({ paused: 'ждём заказчика до января', pause_id: pause.id, pause_review_on: addDays(team.pauses.get(pause.id).reviewOn, 0) });
    const goal = team.goals.create({ projectId: P, title: 'Цель' }, OWNER);
    team.updateTask(covered.id, { goalId: goal.id }, OWNER);
    team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'task', taskId: covered.id, label: 'По тикету' }] }] }, OWNER);
    const w = team.goals.widget(goal.id).tracks[0]!.items[0] as any;
    expect(w).toMatchObject({ state: 'paused', paused: 'ждём заказчика до января', pause: { id: pause.id, since: pause.pausedAt, reviewOn: addDays(today(), 7) } });

    // lifting the task lifts the ticket's pause, and the owner is told that the whole ticket is free
    team.setPause(covered.id, '', OWNER);
    expect(team.task(covered.id).pausedReason).toBeNull();
    expect(team.pauses.get(pause.id).status).toBe('lifted');
    const resumed = events('ticket.resumed');
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.payload).toMatchObject({ pauseId: pause.id, trackerKey: 'DEMO-7', reason: null, taskIds: [covered.id] });
    expect(resumed[0]!.summary).toContain('пауза снята с тикета DEMO-7 целиком');
    expect(team.nudgeStalled(0, 0).map((x) => x.id)).toContain(covered.id);
  });

  it('the task\'s own pause wins over its ticket\'s; lifting lifts both', () => {
    const { team, P, mk, events } = setup();
    const t = mk('По тикету', { externalKey: 'DEMO-3' });
    team.pauses.setTicket(P, 'DEMO-3', 'тикет ждёт', OWNER);
    team.setPause(t.id, 'своя причина', OWNER);
    expect(team.task(t.id).pausedReason).toBe('своя причина');
    expect(team.pauses.activeByTask(P).get(t.id)!.taskId).toBe(t.id);
    team.setPause(t.id, null, OWNER);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect(events('task.resumed')).toHaveLength(1); expect(events('ticket.resumed')).toHaveLength(1);
  });

  it('extend moves the review date, keeps the history and refuses a past or a malformed date; a lifted pause is 409', () => {
    const { team, mk, events } = setup();
    const t = mk('Задача');
    team.setPause(t.id, 'подождать', OWNER);
    const p = team.pauses.forTask(team.task(t.id))!;
    const to = addDays(today(), 12);
    team.pauses.extend(p.id, to, OWNER);
    expect(team.pauses.get(p.id).reviewOn).toBe(to);
    expect(team.pauses.view(p.id).extensions).toEqual([{ fromOn: addDays(today(), 7), toOn: to, by: 'owner', at: expect.any(String) }]);
    expect(events('pause.extended')[0]).toMatchObject({ taskId: t.id, payload: { pauseId: p.id, from: addDays(today(), 7), to } });
    expect(() => team.pauses.extend(p.id, addDays(today(), -1), OWNER)).toThrow('не может быть раньше');
    expect(() => team.pauses.extend(p.id, '2027-02-30', OWNER)).toThrow('ГГГГ-ММ-ДД');
    expect(() => team.pauses.extend(p.id, 'завтра', OWNER)).toThrow('ГГГГ-ММ-ДД');
    expect(() => team.setPause(t.id, 'подождать', OWNER, '2020-01-01')).toThrow('не может быть раньше');
    team.pauses.lift(p.id, OWNER);
    expect(() => team.pauses.extend(p.id, to, OWNER)).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => team.pauses.lift(p.id, OWNER)).toThrow(expect.objectContaining({ status: 409 }));
  });
});

describe('pauses: the daily review', () => {
  const reviewSetup = () => {
    const s = setup();
    const { team, P, mk } = s;
    const task = mk('Письма о заказе');
    team.setPause(task.id, 'ждём выбора провайдера', OWNER, today());
    const tp = team.pauses.forTask(team.task(task.id))!;
    // the pause began an hour ago: what happened since is news
    const since = new Date(Date.now() - 3_600_000).toISOString();
    team.db.update('pauses', tp.id, { pausedAt: since });
    team.db.run("UPDATE events SET ts = ? WHERE task_id = ? AND type = 'task.created'", new Date(Date.now() - 7_200_000).toISOString(), task.id);
    team.updateTask(task.id, { description: 'Письмо покупателю' }, OWNER);
    // a ticket of the mock tracker: a comment before the pause, one after it
    (team.gateway.tracker as MockTracker).create({ key: 'DEMO-7', project: 'DEMO', title: 'Первая версия' });
    team.db.update('tracker_issues', 'DEMO-7', { comments: [{ at: new Date(Date.now() - 7_200_000).toISOString(), author: 'Анна', text: 'старое' }] }, 'key');
    const kp = team.pauses.setTicket(P, 'DEMO-7', 'ждём заказчика', OWNER, today()).pause;
    team.db.update('pauses', kp.id, { pausedAt: new Date(Date.parse(since) + 1000).toISOString() });
    return { ...s, task, tp, kp };
  };
  const dues = (team: Team) => team.db.all<TeamEvent>('events', "type = 'pause.review_due' ORDER BY id");

  it('before the set time nothing; at it one message per project with every due item, its target, since when, reason and news', async () => {
    const { team, P, task, tp, kp } = reviewSetup();
    await team.pauses.pauseTask(task.id, 'ждём выбора провайдера', OWNER);   // the same reason: nothing changes
    expect(await team.pauseReview.tick(at(0, 9, 59))).toBe(0);
    expect(dues(team)).toHaveLength(0);
    await team.gateway.tracker.update('DEMO-7', { comment: 'x'.repeat(500), author: 'Анна' });
    expect(await team.pauseReview.tick(at(0, 10, 0))).toBe(1);
    const [e] = dues(team);
    expect(e).toMatchObject({ projectId: P, actorKind: 'system', payload: { day: today(), pauseIds: [tp.id, kp.id] } });
    const text = String(e!.payload.text);
    expect(text).toContain('aya · Заказы');
    expect(text).toContain('Паузы на пересмотр: 2. Сегодня срок решить: снять или продлить.');
    expect(text).toContain('1. Задача «Письма о заказе»');
    expect(text).toContain(`На паузе с ${localDay(new Date(Date.now() - 3_600_000))} (владелец), пересмотр: ${today()}`);
    expect(text).toContain('Причина: ждём выбора провайдера');
    expect(text).toMatch(/Что нового с начала паузы: \d{4}-\d{2}-\d{2} «Письма о заказе»: description/);
    expect(text).toContain('2. Тикет DEMO-7 «Первая версия»');
    expect(text).toContain('Причина: ждём заказчика');
    // the tracker's comment is cut, the old one is no news, the mock keeps no status history
    expect(text).toContain(`Анна: ${'x'.repeat(200)}…`);
    expect(text).not.toContain('x'.repeat(201));
    expect(text).not.toContain('старое');
    expect(text).toContain('смены статуса: определить не удалось, сейчас: To Do');
    // only the ready text goes into the log, not the tracker's objects
    expect(Object.keys(e!.payload).sort()).toEqual(['day', 'pauseIds', 'text']);
    expect(team.pauses.get(tp.id).lastRemindedOn).toBe(today());

    // a second tick the same day: nothing
    expect(await team.pauseReview.tick(at(0, 15))).toBe(0);
    // no answer: the next day the same items again
    expect(await team.pauseReview.tick(at(1, 10, 1))).toBe(1);
    expect(dues(team)[1]!.payload.pauseIds).toEqual([tp.id, kp.id]);
    // lifted: gone; extended: gone until its new date
    team.pauses.lift(tp.id, OWNER);
    team.pauses.extend(kp.id, addDays(today(), 4), OWNER);
    expect(await team.pauseReview.tick(at(2, 10, 1))).toBe(0);
    expect(await team.pauseReview.tick(at(4, 10, 1))).toBe(1);
    expect(dues(team)[2]!.payload.pauseIds).toEqual([kp.id]);
  });

  it('a tracker that fails: the news of the ticket could not be determined, the rest of the message goes', async () => {
    const { team } = reviewSetup();
    const broken: Tracker = { ...new MockTracker(team), get: async () => { throw new Error('сеть недоступна'); }, list: async () => [], update: async () => { throw new Error('x'); }, open: async () => { throw new Error('x'); } };
    team.gateway.tracker = broken;
    expect(await team.pauseReview.tick(at(0, 10, 5))).toBe(1);
    const text = String(dues(team)[0]!.payload.text);
    expect(text).toContain('2. Тикет DEMO-7\n');
    expect(text).toContain('Что нового с начала паузы: определить не удалось (сеть недоступна)');
    expect(text).toContain('1. Задача «Письма о заказе»');
  });

  it('the time is set like the guard\'s digest: HH:MM or null for 10:00', async () => {
    const { team, app, call } = (() => { const s = setup(); const app = createHttpApp(s.team, s.runtime); const token = ensureToken(s.team); const call = async (method: string, p: string, body?: unknown) => { const r = await app.request(`/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, json: await r.json() as any }; }; return { ...s, app, call }; })();
    expect(app).toBeTruthy();
    expect((await call('POST', '/pauses/review-at', { at: '08:15' })).json).toEqual({ ok: true, at: '08:15' });
    expect(team.pauseReview.at()).toBe('08:15');
    expect((await call('POST', '/pauses/review-at', { at: '25:00' })).status).toBe(400);
    expect((await call('POST', '/pauses/review-at', { at: null })).json).toEqual({ ok: true, at: '10:00' });
  });
});

describe('pauses: delivery to the owner', () => {
  const deliverySetup = () => {
    const s = setup();
    const a = s.mk('Первая'); const b = s.mk('Вторая');
    s.team.setPause(a.id, 'раз', OWNER, today()); s.team.setPause(b.id, 'два', OWNER, today());
    const pa = s.team.pauses.forTask(s.team.task(a.id))!; const pb = s.team.pauses.forTask(s.team.task(b.id))!;
    // the message lists the oldest pause first
    s.team.db.update('pauses', pa.id, { pausedAt: new Date(Date.now() - 60_000).toISOString() });
    return { ...s, a, b, pa, pb };
  };
  const wait = () => new Promise((r) => setTimeout(r, 30));
  /** The day of today's message, as the buttons carry it. */
  const D = () => today().replace(/-/g, '');

  it('a chat whose bot reads presses gets the text with lift / +7 / +30 buttons per item; another chat the text alone', async () => {
    const { team, pa, pb } = deliverySetup();
    const withButtons: { text: string; buttons?: Button[][] }[] = []; const plain: { text: string; buttons?: Button[][] }[] = [];
    const n1 = new OwnerNotifier(team, { send: async (text, buttons) => { withButtons.push({ text, buttons }); } }, 'http://aya.test', 60_000, { actions: true });
    const n2 = new OwnerNotifier(team, { send: async (text, buttons) => { plain.push({ text, buttons }); } }, 'http://aya.test', 60_000);
    await team.pauseReview.tick(at(0, 10, 1)); await wait();
    expect(withButtons).toHaveLength(1);
    expect(withButtons[0]!.text).toContain('Паузы на пересмотр: 2');
    expect(withButtons[0]!.text).toMatch(/http:\/\/aya\.test\/\?p=.*#tasks/);
    expect(withButtons[0]!.buttons).toEqual([
      [{ text: '▶ Снять №1', data: `pl:${pa.id}:${D()}` }, { text: '+7 дн. №1', data: `px:${pa.id}:7:${D()}` }, { text: '+30 дн. №1', data: `px:${pa.id}:30:${D()}` }],
      [{ text: '▶ Снять №2', data: `pl:${pb.id}:${D()}` }, { text: '+7 дн. №2', data: `px:${pb.id}:7:${D()}` }, { text: '+30 дн. №2', data: `px:${pb.id}:30:${D()}` }],
    ]);
    for (const row of withButtons[0]!.buttons!) for (const b of row) expect(Buffer.byteLength(b.data)).toBeLessThanOrEqual(64);
    expect(plain).toHaveLength(1);
    expect(plain[0]!.text).toContain('Паузы на пересмотр: 2');
    expect(plain[0]!.buttons).toBeUndefined();
    n1.close(); n2.close();
  });

  it('a press lifts or extends and keeps the buttons of the items still due; a press on a settled pause is "already not waiting"', async () => {
    const { team, pa, pb, a } = deliverySetup();
    await team.pauseReview.tick(at(0, 10, 1));
    const r1 = await act(team, `pl:${pa.id}:${D()}`);
    expect(r1.line).toBe('▶ Пауза снята: «Первая»');
    expect(team.task(a.id).pausedReason).toBeNull();
    expect(r1.buttons).toEqual([[{ text: '▶ Снять №2', data: `pl:${pb.id}:${D()}` }, { text: '+7 дн. №2', data: `px:${pb.id}:7:${D()}` }, { text: '+30 дн. №2', data: `px:${pb.id}:30:${D()}` }]]);
    const r2 = await act(team, `px:${pb.id}:7:${D()}`);
    expect(team.pauses.get(pb.id).reviewOn).toBe(addDays(today(), 7));
    expect(r2.line).toBe(`⏩ «Вторая»: пауза продлена, пересмотр ${addDays(today(), 7)}`);
    expect(r2.buttons).toEqual([]);
    expect((await act(team, `pl:${pa.id}:${D()}`)).line).toMatch(/^Уже не ждёт/);
    expect((await act(team, `px:${pa.id}:30:${D()}`)).line).toMatch(/^Уже не ждёт/);
    expect((await act(team, `pl:ps_nosuchpause:${D()}`)).line).toMatch(/^Уже не ждёт/);
  });

  it('a press on an older card keeps that card\'s buttons and numbers, never another day\'s list', async () => {
    const { team, pa, pb, mk } = deliverySetup();
    // yesterday's card listed A (№1) and B (№2); today a third pause C came due, and today's message has not gone yet
    const yesterday = addDays(today(), -1); const y = yesterday.replace(/-/g, '');
    team.db.run('UPDATE pauses SET last_reminded_on = ? WHERE id IN (?, ?)', yesterday, pa.id, pb.id);
    team.emit({ type: 'pause.review_due', projectId: pa.projectId, actor: OWNER, summary: 'Паузы на пересмотр: 2', payload: { day: yesterday, pauseIds: [pa.id, pb.id], text: '…' } });
    const c = mk('Третья'); team.setPause(c.id, 'три', OWNER, today());
    const r = await act(team, `pl:${pa.id}:${y}`);
    expect(r.line).toBe('▶ Пауза снята: «Первая»');
    expect(r.buttons).toEqual([[{ text: '▶ Снять №2', data: `pl:${pb.id}:${y}` }, { text: '+7 дн. №2', data: `px:${pb.id}:7:${y}` }, { text: '+30 дн. №2', data: `px:${pb.id}:30:${y}` }]]);
    // a card whose message is not found keeps no buttons
    expect((await act(team, `px:${pb.id}:7:20200101`)).buttons).toBeUndefined();
    expect(team.pauses.get(pb.id).reviewOn).toBe(addDays(today(), 7));
  });

  it('the bot edits the card with the outcome and the buttons that are left', async () => {
    const { team, pa, pb } = deliverySetup();
    await team.pauseReview.tick(at(0, 10, 1));
    const edited: { text: string; buttons?: Button[][] }[] = [];
    const api = { answer: async () => {}, edit: async (_t: string, _c: string, _m: number, text: string, buttons?: Button[][]) => { edited.push({ text, buttons }); } } as unknown as BotApi;
    const target = { send: async () => {} };
    expect(await ownerAction(team, api, 'tok', '1', target, { updateId: 1, chatId: '1', text: null, press: { id: 'cb', data: `pl:${pa.id}:${D()}`, messageId: 7, text: 'Паузы на пересмотр: 2' } })).toBe(true);
    expect(edited[0]!.text).toBe('Паузы на пересмотр: 2\n\n▶ Пауза снята: «Первая»');
    expect(edited[0]!.buttons).toEqual([[{ text: '▶ Снять №2', data: `pl:${pb.id}:${D()}` }, { text: '+7 дн. №2', data: `px:${pb.id}:7:${D()}` }, { text: '+30 дн. №2', data: `px:${pb.id}:30:${D()}` }]]);
    await ownerAction(team, api, 'tok', '1', target, { updateId: 2, chatId: '1', text: null, press: { id: 'cb', data: `pl:${pb.id}:${D()}`, messageId: 7, text: edited[0]!.text } });
    expect(edited[1]!.buttons).toBeUndefined();
  });
});

describe('pauses: the console', () => {
  const httpSetup = () => {
    const s = setup();
    const app = createHttpApp(s.team, s.runtime); const token = ensureToken(s.team);
    const call = async (method: string, p: string, body?: unknown) => {
      const r = await app.request(`/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    return { ...s, call };
  };

  it('lists, pauses a ticket, lifts and extends, with 409 and 400 where they belong', async () => {
    const { call, P, mk, team } = httpSetup();
    const t = mk('По тикету', { externalKey: 'DEMO-4' });
    const created = await call('POST', '/pauses', { projectId: P, trackerKey: 'demo-4', reason: 'ждём ответа', reviewOn: addDays(today(), 5) });
    expect(created.status).toBe(201);
    expect(created.json).toMatchObject({ projectId: P, target: { kind: 'ticket', key: 'DEMO-4', taskIds: [t.id] }, reason: 'ждём ответа', reviewOn: addDays(today(), 5), reviewSource: 'owner', status: 'active', due: false, pausedBy: 'owner' });
    expect((await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-4', reason: 'по-другому' })).status).toBe(200);
    expect((await call('POST', '/pauses', { projectId: P, trackerKey: 'не ключ', reason: 'x' })).status).toBe(400);
    expect((await call('POST', '/pauses', { projectId: P, trackerKey: 'DEMO-9', reason: 'x', reviewOn: '2020-01-01' })).status).toBe(400);
    const id = created.json.id;
    expect((await call('GET', `/tasks/${t.id}`)).json).toMatchObject({ pausedReason: 'по-другому', pause: { id, reason: 'по-другому', reviewOn: addDays(today(), 5), target: 'ticket', key: 'DEMO-4' } });
    expect((await call('GET', '/tasks?project=' + P)).json.tasks.find((x: any) => x.id === t.id).pause.id).toBe(id);
    expect((await call('POST', `/pauses/${id}/extend`, { reviewOn: 'скоро' })).status).toBe(400);
    expect((await call('POST', `/pauses/${id}/extend`, { reviewOn: addDays(today(), -3) })).status).toBe(400);
    expect((await call('POST', `/pauses/${id}/extend`, { reviewOn: addDays(today(), 9) })).json).toMatchObject({ reviewOn: addDays(today(), 9), extensions: [{ fromOn: addDays(today(), 5), toOn: addDays(today(), 9), by: 'owner' }] });
    // a due one comes first
    const other = mk('Своя'); team.setPause(other.id, 'стоп', OWNER, today());
    const list = (await call('GET', `/pauses?project=${P}`)).json;
    expect(list).toMatchObject({ projectId: P, today: today(), reviewAt: '10:00' });
    expect(list.pauses.map((x: any) => [x.target.kind, x.due])).toEqual([['task', true], ['ticket', false]]);
    expect((await call('POST', `/pauses/${id}/lift`, {})).json).toMatchObject({ status: 'lifted', liftedBy: 'owner' });
    expect((await call('POST', `/pauses/${id}/lift`, {})).status).toBe(409);
    expect((await call('POST', `/pauses/${id}/extend`, { reviewOn: addDays(today(), 9) })).status).toBe(409);
    expect((await call('POST', '/pauses/ps_nosuchpause/lift', {})).status).toBe(404);
    expect((await call('GET', `/pauses?project=${P}&status=lifted`)).json.pauses.map((x: any) => x.id)).toEqual([id]);
    expect((await call('GET', `/pauses?project=${P}&status=all`)).json.pauses).toHaveLength(2);
  });

  it('PATCH of a task: a reason with a date, a date alone extends, a date on an unpaused task is 400; pausedReason as before', async () => {
    const { call, mk, team } = httpSetup();
    const t = mk('Задача');
    const r = await call('PATCH', `/tasks/${t.id}`, { pausedReason: 'стоп', pauseReviewOn: addDays(today(), 3) });
    expect(r.json.pausedReason).toBe('стоп');
    const p = team.pauses.forTask(team.task(t.id))!;
    expect(p).toMatchObject({ reviewOn: addDays(today(), 3), reviewSource: 'owner' });
    expect((await call('PATCH', `/tasks/${t.id}`, { pauseReviewOn: addDays(today(), 8) })).status).toBe(200);
    expect(team.pauses.get(p.id).reviewOn).toBe(addDays(today(), 8));
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: null })).json.pausedReason).toBeNull();
    const free = await call('PATCH', `/tasks/${t.id}`, { pauseReviewOn: addDays(today(), 8) });
    expect(free.status).toBe(400); expect(free.json.error).toContain('нужна причина паузы');
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: 'x', pauseReviewOn: '28.12.2026' })).status).toBe(400);
  });
});

describe('pauses: the agents\' tools', () => {
  it('task_update with pause_review_on, pause_list, ticket_pause, pause_lift and pause_extend; another project\'s pause is not found', async () => {
    const { team, P, pm, lead, mk } = setup();
    const t = mk('Задача');
    const as = tool(team, pm);
    expect((await as('task_update', { task_id: t.id, paused_reason: 'владелец сказал подождать', pause_review_on: addDays(today(), 2) })).json).toMatchObject({ paused: 'владелец сказал подождать', pause_review_on: addDays(today(), 2) });
    expect((await as('task_update', { task_id: t.id, pause_review_on: addDays(today(), 6) })).json.pause_review_on).toBe(addDays(today(), 6));
    const k = await as('ticket_pause', { key: 'demo-11', reason: 'владелец: ждём заказчика' });
    expect(k.isError).toBe(false);
    expect(k.json).toMatchObject({ target: { ticket: 'DEMO-11', task_ids: [] }, reason: 'владелец: ждём заказчика', review_on: addDays(today(), 7), status: 'active' });
    expect(team.pauses.get(k.json.id).pausedBy).toBe(`agent:${pm.id}`);
    const list = (await as('pause_list', {})).json;
    expect(list.map((x: any) => x.target.ticket ?? x.target.task_id).sort()).toEqual(['DEMO-11', t.id].sort());
    expect((await tool(team, lead)('pause_extend', { pause_id: k.json.id, review_on: addDays(today(), 9) })).json.review_on).toBe(addDays(today(), 9));
    expect((await as('pause_lift', { pause_id: k.json.id })).json.status).toBe('lifted');
    expect((await as('pause_lift', { pause_id: k.json.id })).isError).toBe(true);
    expect((await as('task_update', { task_id: t.id, paused_reason: '' })).json.paused).toBeUndefined();
    const other = createProject(team, { name: 'Чужой', goal: 'x', executor: 'fake', repoPath: process.cwd(), start: false });
    const foreign = team.pauses.setTicket(other.id, 'DEMO-12', 'чужая', OWNER).pause;
    const r = await as('pause_lift', { pause_id: foreign.id });
    expect(r.isError).toBe(true); expect(r.text).toContain('не найдена');
    expect(team.pauses.get(foreign.id).status).toBe('active');
    expect(P).toBeTruthy();
  });
});
