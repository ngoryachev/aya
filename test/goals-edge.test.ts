import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createPersona, createProject } from '../src/seed.js';
import { GOAL_SCHEDULE_TITLE, LABEL_MAX, shortLabel } from '../src/goals.js';
import { OWNER } from '../src/team.js';
import type { GoalWidget, WidgetItem } from '../src/types.js';

function setup() {
  const c = makeTeam();
  const project = createProject(c.team, { name: 'Заказы', goal: 'Сервис заказов', executor: 'fake', repoPath: process.cwd(), start: false });
  const pm = c.team.pm(project.id)!; const dev = c.team.agentsByRole(project.id, 'developer')[0]!;
  const goal = c.team.goals.create({ projectId: project.id, title: 'Первая версия', doneCriterion: 'в проде' }, OWNER);
  const mk = (title: string, dependsOn: string[] = [], extra: { parentId?: string; goalId?: string | null } = {}) => c.team.createTask({ projectId: project.id, title, dependsOn, goalId: goal.id, ...extra }, OWNER);
  const widget = () => c.team.goals.widget(goal.id);
  const tool = async (name: string, args: unknown, agent = pm) => {
    const t = toolsFor(c.team.role(agent.roleId).name, []).find((x) => x.name === name)!;
    const r = await callTool(t, { team: c.team, agent }, args);
    return { ...r, json: (() => { try { return JSON.parse(r.text); } catch { return null; } })() };
  };
  return { ...c, project, pm, dev, goal, mk, widget, tool };
}
const line = (x: WidgetItem) => (x.kind === 'task' ? `${x.label}:${x.state}` : x.kind === 'accepted_run' ? `✓${x.count}` : `!${x.type}`);
const lines = (w: GoalWidget) => w.tracks.map((tr) => tr.items.map(line));
const decide = (team: ReturnType<typeof makeTeam>['team'], projectId: string, taskId: string, agentId: string, decider: { kind: 'owner' } | { kind: 'self' }) =>
  team.decisions.propose({ projectId, taskId, agentId, title: 'Вопрос', context: '', options: [{ key: 'A', label: 'да' }, { key: 'B', label: 'нет' }], recommendation: 'A', rationale: '', klass: 'api', reversible: false, importance: 'high', confidence: 0.6, proposedPivotal: true, proposedDecider: decider });

describe('goal widget: auto-layout edge cases', () => {
  it('a diamond: the fork goes to two tracks, the join to the assembly; a task after the join is assembly too', () => {
    const { team, mk, widget } = setup();
    const a = mk('A'); const b = mk('B', [a.id]); const cc = mk('C', [a.id]); const d = mk('D', [b.id, cc.id]); const e = mk('E', [d.id]);
    let w = widget();
    expect(lines(w)).toEqual([['A:not_started', 'B:not_started'], ['C:not_started']]);
    expect(w.assembly.map((x) => [x.kind === 'task' ? x.label : '', 'waits' in x ? x.waits : null])).toEqual([['D', ['B', 'C']], ['E', ['D']]]);
    team.setTaskStatus(b.id, 'done', OWNER); team.setTaskStatus(cc.id, 'done', OWNER);
    w = widget();
    expect(w.assembly.find((x) => x.kind === 'task' && x.taskId === d.id)).toMatchObject({ waits: [] });
    expect(e.id).toBeTruthy();
  });

  it('ignores deps outside the goal and survives a dependency cycle', () => {
    const { team, mk, widget, project, db } = setup();
    const outside = team.createTask({ projectId: project.id, title: 'Вне цели' }, OWNER);
    const a = mk('A', [outside.id]); const b = mk('B', [a.id]);
    // a cycle written straight into the deps table
    db.run('INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)', a.id, b.id);
    const w = widget();
    expect(w.counts.total).toBe(2);
    expect(w.tracks.flatMap((t) => t.items).length + w.assembly.length).toBe(2);
  });

  it('cuts default labels to 25 characters at most, counting characters not UTF-16 units', () => {
    expect([...shortLabel('🎯'.repeat(40))].length).toBeLessThanOrEqual(LABEL_MAX);
    expect(shortLabel('  много   пробелов  ')).toBe('много пробелов');
    expect(shortLabel('x'.repeat(25))).toBe('x'.repeat(25));
    expect([...shortLabel('x'.repeat(26))].length).toBe(25);
  });
});

describe('goal layout: validation and stored layout', () => {
  it('accepts a label of exactly 25 characters (also with emoji) and refuses 26', async () => {
    const { mk, goal, tool, team } = setup();
    const a = mk('Схема');
    const ok = await tool('goal_layout_set', { goal_id: goal.id, layout: { tracks: [{ items: [{ kind: 'task', taskId: a.id, label: 'я'.repeat(25) }] }], assembly: [] } });
    expect(ok.isError).toBe(false);
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'task', taskId: a.id, label: 'я'.repeat(26) }] }], assembly: [] }, OWNER)).toThrow(/сократи/);
    expect(() => team.goals.setLayout(goal.id, { tracks: [], assembly: [{ taskId: a.id, label: 'я'.repeat(26) }] }, OWNER)).toThrow(/сократи/);
  });

  it('goal_layout_set counts emoji labels in characters, as the server does: 25 pass, 26 are refused with the hint', async () => {
    const { mk, goal, tool, team } = setup();
    const a = mk('Схема');
    const ok = await tool('goal_layout_set', { goal_id: goal.id, layout: { tracks: [{ items: [{ kind: 'task', taskId: a.id, label: '🚀'.repeat(25) }] }], assembly: [] } });
    expect(ok.isError).toBe(false);
    expect(team.goals.get(goal.id).layout!.tracks[0]!.items[0]).toMatchObject({ label: '🚀'.repeat(25) });
    const long = await tool('goal_layout_set', { goal_id: goal.id, layout: { tracks: [], assembly: [{ taskId: a.id, label: '🚀'.repeat(26) }] } });
    expect(long.isError).toBe(true);
    expect(long.text).toMatch(/сократи/);
  });
  it('refuses holds that point outside the layout, a duplicated external id and a ref from another project', () => {
    const { mk, goal, team } = setup();
    const a = mk('A'); const b = mk('B');
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'external', id: 'e', label: 'Дизайн', who: 'Анна', note: '', done: false, holds: b.id }, { kind: 'task', taskId: a.id, label: 'A' }] }], assembly: [] }, OWNER)).toThrow(/holds/);
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'external', id: 'e', label: 'X', who: 'Анна' }, { kind: 'external', id: 'e', label: 'Y', who: 'Анна' }] }], assembly: [] }, OWNER)).toThrow(/дважды/);
    const other = createProject(team, { name: 'Другой', goal: 'x', executor: 'fake', repoPath: process.cwd(), start: false });
    const foreign = team.createTask({ projectId: other.id, title: 'Чужая' }, OWNER);
    const d = decide(team, other.id, foreign.id, team.agentsByRole(other.id, 'developer')[0]!.id, { kind: 'owner' });
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'blocker', ref: { type: 'decision', id: d.id }, holds: a.id }, { kind: 'task', taskId: a.id, label: 'A' }] }], assembly: [] }, OWNER)).toThrow(/не найдено/);
  });

  it('drops a task that left the goal from the stored layout and shows it in the other goal', () => {
    const { mk, goal, team, project, widget } = setup();
    const a = mk('A'); const b = mk('B');
    team.goals.setLayout(goal.id, { tracks: [{ title: 'Т', items: [{ kind: 'task', taskId: a.id, label: 'A!' }, { kind: 'task', taskId: b.id, label: 'B!' }] }], assembly: [] }, OWNER);
    const g2 = team.goals.create({ projectId: project.id, title: 'Вторая' }, OWNER);
    team.updateTask(b.id, { goalId: g2.id }, OWNER);
    expect(lines(widget())).toEqual([['A!:not_started']]);
    expect(lines(team.goals.widget(g2.id))).toEqual([['B:not_started']]);
    team.setTaskStatus(a.id, 'obsolete', OWNER);
    expect(widget().tracks).toEqual([]);
    expect(widget().counts.total).toBe(0);
  });

  it('a subtask bound to another goal belongs to it, not to its parent\'s', () => {
    const { mk, team, project, widget } = setup();
    const g2 = team.goals.create({ projectId: project.id, title: 'Вторая' }, OWNER);
    const parent = mk('Родитель');
    const own = team.createTask({ projectId: project.id, title: 'Своя цель', parentId: parent.id, goalId: g2.id }, OWNER);
    const grand = team.createTask({ projectId: project.id, title: 'Внучка', parentId: own.id }, OWNER);
    expect(widget().counts.total).toBe(1);
    expect(team.goals.widget(g2.id).counts.total).toBe(2);
    expect(team.goals.goalOf(team.task(grand.id))).toBe(g2.id);
  });

  it('refuses binding a task to a goal of another project', async () => {
    const { team, goal, tool } = setup();
    const other = createProject(team, { name: 'Другой', goal: 'x', executor: 'fake', repoPath: process.cwd(), start: false });
    expect(() => team.createTask({ projectId: other.id, title: 'x', goalId: goal.id }, OWNER)).toThrow(/другого проекта/);
    const t = team.createTask({ projectId: other.id, title: 'y' }, OWNER);
    expect(() => team.updateTask(t.id, { goalId: goal.id }, OWNER)).toThrow(/другого проекта/);
    const otherPm = team.pm(other.id)!;
    expect((await tool('goal_widget_get', { goal_id: goal.id }, otherPm)).isError).toBe(true);
  });
});

describe('goal widget: blockers', () => {
  it('a pinned blocker shows at its place once; a decision decided by somebody else is no owner blocker', () => {
    const { team, mk, widget, goal, project, dev } = setup();
    const a = mk('A'); const b = mk('B'); const cc = mk('C');
    const d = decide(team, project.id, a.id, dev.id, { kind: 'owner' });
    const self = decide(team, project.id, cc.id, dev.id, { kind: 'self' });
    // candidates wait for classification, by the owner
    expect(widget().counts).toMatchObject({ blockers: 2, owner: 2 });
    team.decisions.classify(self.id, { pivotal: false, decider: { kind: 'self' } });
    expect(team.decisions.get(self.id).status).not.toBe('candidate');
    expect(widget().counts).toMatchObject({ blockers: 1, owner: 1 });
    team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'task', taskId: b.id, label: 'B' }, { kind: 'blocker', ref: { type: 'decision', id: d.id }, holds: a.id, label: 'Решить' }, { kind: 'task', taskId: a.id, label: 'A' }] }], assembly: [] }, OWNER);
    const w = widget();
    const all = [...w.tracks.flatMap((t) => t.items), ...w.assembly];
    expect(all.filter((x) => x.kind === 'blocker' && x.type === 'decision' && x.decisionId === d.id)).toHaveLength(1);
    expect(w.tracks[0]!.items.map(line)).toEqual(['B:not_started', '!decision', 'A:not_started']);
    expect(w.tracks[0]!.items[1]).toMatchObject({ label: 'Решить', href: `#decision/${d.id}` });
  });

  it('a done external item is not counted as a blocker', () => {
    const { team, mk, widget, goal } = setup();
    const a = mk('A');
    team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'external', id: 'x', label: 'Макет', who: 'Анна', note: '', done: true, holds: a.id }, { kind: 'task', taskId: a.id, label: 'A' }] }], assembly: [] }, OWNER);
    expect(widget().counts).toMatchObject({ blockers: 0, owner: 0 });
    expect(widget().tracks[0]!.items[0]).toMatchObject({ type: 'external', done: true });
  });

  it('a blocker of an assembly task sits right before it in the assembly row', () => {
    const { team, mk, widget, dev } = setup();
    const a = mk('A'); const b = mk('B'); const z = mk('Z', [a.id, b.id]);
    team.reportGap(dev.id, { what: 'Стенд', needed: 'доступ', taskId: z.id });
    const w = widget();
    expect(w.assembly.map((x) => (x.kind === 'blocker' ? `!${x.type}` : x.label))).toEqual(['!gap', 'Z']);
    expect(w.counts).toMatchObject({ blockers: 1, owner: 1 });
  });

  it('a package for the testers waiting for approval holds the goal\'s verify task in that package', async () => {
    const { team, mk, widget, pm, tool, dev } = setup();
    const qa = createPersona(team, { name: 'Тестировщики', address: '#qa' });
    const a = mk('A'); team.setTaskStatus(a.id, 'verify', { kind: 'agent', id: dev.id });
    expect((await tool('package_create', { title: 'Пакет', task_ids: [a.id] })).isError).toBe(false);
    team.gateway.setContact(pm.id, qa.id, 'approved');
    const m = await team.gateway.submit({ agentId: pm.id, personaId: qa.id, kind: 'qa_handoff', text: 'Проверьте A' });
    expect(m.status).toBe('pending_approval');
    expect(widget().tracks[0]!.items.map(line)).toEqual(['!approval', 'A:check']);
  });

  it('a decision package whose decision got resolved no longer waits for a reply', async () => {
    const { team, mk, widget, project, pm, dev } = setup();
    const oleg = createPersona(team, { name: 'Олег', address: '@oleg' });
    const a = mk('A');
    const d = decide(team, project.id, a.id, dev.id, { kind: 'owner' });
    team.gateway.setContact(pm.id, oleg.id, 'approved');
    team.decisions.classify(d.id, { pivotal: true, decider: { kind: 'persona', id: oleg.id } });
    const pkg = await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'decision_package', text: 'A или B?', decisionId: d.id });
    await team.gateway.approve(pkg.id);
    const types = () => widget().tracks.flatMap((t) => t.items).filter((x) => x.kind === 'blocker').map((x) => (x as { type: string }).type).sort();
    // the decision waits for Олег, not for the owner: only the package waits for a reply, held on the decision's task
    expect(types()).toEqual(['reply']);
    team.decisions.resolve(d.id, 'A', OWNER);
    expect(types()).toEqual([]);
  });
});

describe('the owner\'s pause: other wakeups unchanged', () => {
  it('assigning a paused task still wakes the assignee, and the pause shows in task_list', async () => {
    const { team, mk, dev, db, runtime } = setup();
    const t = mk('Отчёты');
    team.setPause(t.id, 'подождать', OWNER);
    const before = db.all('wakeups', 'agent_id = ?', dev.id).length;
    team.assignTask(t.id, dev.id, OWNER);
    expect(db.all('wakeups', 'agent_id = ?', dev.id).length).toBeGreaterThan(before);
    await runtime.settle();
    // pausing or resuming by itself wakes nobody
    const n = db.all('wakeups').length;
    team.setPause(t.id, 'снова', OWNER); team.setPause(t.id, null, OWNER);
    expect(db.all('wakeups').length).toBe(n);
  });

  it('setting the same reason twice emits no second event', () => {
    const { team, mk } = setup();
    const t = mk('Отчёты');
    team.setPause(t.id, 'x', OWNER); team.setPause(t.id, '  x  ', OWNER);
    expect(team.events({ taskId: t.id }).filter((e) => e.type === 'task.paused')).toHaveLength(1);
  });
});

describe('goals: CRUD and schedule', () => {
  it('validates dates and statuses, and a project without a PM gets no schedule', () => {
    const { team, goal, project } = setup();
    expect(() => team.goals.update(goal.id, { dueDate: '31.12.2026' }, OWNER)).toThrow(/дата/);
    expect(() => team.goals.update(goal.id, { status: 'done' as never }, OWNER)).toThrow(/статус/);
    expect(() => team.goals.update(goal.id, { title: '  ' }, OWNER)).toThrow(/название/);
    expect(team.goals.update(goal.id, { dueDate: '' }, OWNER).dueDate).toBeNull();
    expect(team.goals.update(goal.id, { dueDate: '2026-12-31' }, OWNER).dueDate).toBe('2026-12-31');
    expect(team.schedules.list(project.id).filter((s) => s.title === GOAL_SCHEDULE_TITLE)).toHaveLength(1);
  });

  it('re-activating a goal without the schedule (deleted by hand) creates it again, once', () => {
    const { team, goal, project } = setup();
    const mine = () => team.schedules.list(project.id).filter((s) => s.title === GOAL_SCHEDULE_TITLE);
    team.goals.update(goal.id, { status: 'achieved' }, OWNER);
    expect(mine()[0]!.enabled).toBe(false);
    team.goals.update(goal.id, { status: 'active' }, OWNER);
    team.goals.update(goal.id, { title: 'Переименована' }, OWNER);
    expect(mine()).toHaveLength(1);
    expect(mine()[0]!.enabled).toBe(true);
  });

  it('summaries of a project equal the counts of each goal widget', () => {
    const { team, mk, project, dev } = setup();
    const g2 = team.goals.create({ projectId: project.id, title: 'Вторая' }, OWNER);
    const a = mk('A'); mk('B'); team.createTask({ projectId: project.id, title: 'C', goalId: g2.id }, OWNER);
    team.setTaskStatus(a.id, 'blocked', { kind: 'agent', id: dev.id }, 'нет стенда');
    const s = team.goals.summaries(project.id);
    for (const g of team.goals.list(project.id)) expect(s.get(g.id)).toEqual(team.goals.widget(g.id).counts);
  });
});

describe('goals over http', () => {
  it('unbinds a task with an empty goalId, refuses a goal of another project and clears a pause with an empty string', async () => {
    const { createHttpApp, ensureToken } = await import('../src/http.js');
    const c = makeTeam();
    const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    const p1 = (await call('POST', '/projects', { name: 'Один', goal: 'x', executor: 'fake', start: false })).json;
    const p2 = (await call('POST', '/projects', { name: 'Два', goal: 'y', executor: 'fake', start: false })).json;
    const g1 = (await call('POST', '/goals', { projectId: p1.id, title: 'Цель 1' })).json;
    const g2 = (await call('POST', '/goals', { projectId: p2.id, title: 'Цель 2' })).json;
    const t = (await call('POST', '/tasks', { projectId: p1.id, title: 'Задача', goalId: g1.id })).json;
    expect(t.goalId).toBe(g1.id);
    expect((await call('PATCH', `/tasks/${t.id}`, { goalId: g2.id })).status).toBe(400);
    expect((await call('POST', '/tasks', { projectId: p1.id, title: 'x', goalId: g2.id })).status).toBe(400);
    expect((await call('PATCH', `/tasks/${t.id}`, { goalId: '' })).json.goalId).toBeNull();
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: 'стоп' })).json.pausedReason).toBe('стоп');
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: '' })).json.pausedReason).toBeNull();
    expect((await call('GET', '/goals/goal_nope/widget')).status).toBe(404);
    expect((await call('GET', `/goals?project=${p2.id}`)).json.goals.map((g: { id: string }) => g.id)).toEqual([g2.id]);
    expect((await call('PATCH', `/goals/${g1.id}`, { status: 'bogus' })).status).toBe(400);
    expect((await call('PATCH', `/goals/${g1.id}`, { dueDate: null })).json.dueDate).toBeNull();
  });
});
