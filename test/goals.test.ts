import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createPersona, createProject } from '../src/seed.js';
import { GOAL_SCHEDULE_TEXT, GOAL_SCHEDULE_TITLE } from '../src/goals.js';
import { OWNER } from '../src/team.js';
import type { GoalWidget, Message, Schedule, WidgetItem } from '../src/types.js';

function setup() {
  const c = makeTeam();
  const project = createProject(c.team, { name: 'Заказы', goal: 'Сервис заказов', executor: 'fake', repoPath: process.cwd(), start: false });
  const pm = c.team.pm(project.id)!; const dev = c.team.agentsByRole(project.id, 'developer')[0]!;
  const goal = c.team.goals.create({ projectId: project.id, title: 'Первая версия', doneCriterion: 'Заказ оформляется в проде', dueDate: '2026-12-31' }, OWNER);
  const mk = (title: string, dependsOn: string[] = [], extra: { parentId?: string; goalId?: string | null } = {}) => c.team.createTask({ projectId: project.id, title, dependsOn, goalId: goal.id, ...extra }, OWNER);
  const widget = () => c.team.goals.widget(goal.id);
  const tool = async (name: string, args: unknown, agent = pm) => {
    const t = toolsFor(c.team.role(agent.roleId).name, []).find((x) => x.name === name)!;
    const r = await callTool(t, { team: c.team, agent }, args);
    return { ...r, json: (() => { try { return JSON.parse(r.text); } catch { return null; } })() };
  };
  return { ...c, project, pm, dev, goal, mk, widget, tool };
}

/** One short string per line of a track: `label:state`, `✓N`, or `!type`. */
const line = (x: WidgetItem) => (x.kind === 'task' ? `${x.label}:${x.state}` : x.kind === 'accepted_run' ? `✓${x.count}` : `!${x.type}`);
const lines = (w: GoalWidget) => w.tracks.map((tr) => tr.items.map(line));

describe('goal widget', () => {
  it('shows each task in its state and hides what is no longer needed', async () => {
    const { team, db, mk, widget, dev } = setup();
    const by = { kind: 'agent' as const, id: dev.id };
    mk('Открытая');
    team.setTaskStatus(mk('В работе').id, 'in_progress', by);
    team.setTaskStatus(mk('На приёмке').id, 'verify', by);
    const merged = mk('Слита, не принята'); team.setTaskStatus(merged.id, 'in_progress', by); db.update('tasks', merged.id, { merged: true });
    team.setTaskStatus(mk('Принята').id, 'done', by);
    team.setTaskStatus(mk('Заблокирована').id, 'blocked', by, 'нет стенда');
    team.setPause(mk('На паузе').id, 'ждём бюджет', OWNER);
    team.setTaskStatus(mk('Неактуальна').id, 'obsolete', by);
    team.setTaskStatus(mk('Отменена').id, 'cancelled', by);
    const w = widget();
    expect(lines(w).flat().filter((x) => !x.startsWith('!'))).toEqual(['Открытая:not_started', 'В работе:in_progress', 'На приёмке:check', 'Слита, не принята:check', 'Принята:accepted', 'Заблокирована:blocked', 'На паузе:paused']);
    expect(w.counts).toMatchObject({ total: 7, accepted: 1 });
    // the pause is neither a status nor a blocker
    expect(team.task(w.tracks[6]!.items[0]!.kind === 'task' ? w.tracks[6]!.items[0]!.taskId : '').status).toBe('open');
    expect(w.tracks[6]!.items.map(line)).toEqual(['На паузе:paused']);
  });

  it('folds accepted tasks in a row into one line, but not a single one', () => {
    const { team, mk, widget } = setup();
    const a = mk('Схема'); const b = mk('Миграции', [a.id]); const cc = mk('API', [b.id]); const d = mk('Экспорт', [cc.id]);
    for (const t of [a, b, d]) team.setTaskStatus(t.id, 'done', OWNER);
    const w = widget();
    expect(lines(w)).toEqual([['✓2', 'API:not_started', 'Экспорт:accepted']]);
    const run = w.tracks[0]!.items[0]!;
    expect(run.kind === 'accepted_run' && run.items.map((x) => x.label)).toEqual(['Схема', 'Миграции']);
    expect(w.counts).toMatchObject({ accepted: 3, total: 4 });
  });

  it('places chains as tracks and a task waiting on several tracks in the assembly, with what it still waits for', () => {
    const { team, mk, widget } = setup();
    const long = 'Очень длинное название задачи про модель данных';
    const x1 = mk(long); const x2 = mk('API заказов', [x1.id]); const y1 = mk('Экран оплаты');
    const z = mk('Сквозной тест', [x2.id, y1.id]);
    team.setTaskStatus(y1.id, 'done', OWNER);
    const w = widget();
    const cut = [...long].slice(0, 24).join('').trimEnd() + '…';
    expect([...cut].length).toBeLessThanOrEqual(25);
    expect(lines(w)).toEqual([[`${cut}:not_started`, 'API заказов:not_started'], ['Экран оплаты:accepted']]);
    expect(w.assembly).toEqual([expect.objectContaining({ taskId: z.id, label: 'Сквозной тест', waits: ['API заказов'] })]);
  });

  it('keeps the PM\'s layout and appends the tasks it does not name', async () => {
    const { mk, widget, goal, tool, team } = setup();
    const a = mk('Схема'); const b = mk('Миграции');
    const r = await tool('goal_layout_set', { goal_id: goal.id, layout: { tracks: [{ title: 'Бэкенд', items: [{ kind: 'task', taskId: b.id, label: 'Миграции' }, { kind: 'task', taskId: a.id, label: 'Схема БД' }] }], assembly: [] } });
    expect(r.isError).toBe(false);
    expect(team.goals.get(goal.id)).toMatchObject({ layoutBy: expect.stringMatching(/^a_/) });
    mk('Дизайн'); mk('Индексы', [a.id]);
    const w = widget();
    expect(w.tracks.map((t) => t.title)).toEqual(['Бэкенд', null]);
    expect(lines(w)).toEqual([['Миграции:not_started', 'Схема БД:not_started', 'Индексы:not_started'], ['Дизайн:not_started']]);
  });

  it('refuses a long label with a hint to shorten it, and a task that is not the goal\'s', async () => {
    const { mk, goal, tool, team, project } = setup();
    const a = mk('Схема');
    const long = await tool('goal_layout_set', { goal_id: goal.id, layout: { tracks: [{ items: [{ kind: 'task', taskId: a.id, label: 'Метка ровно из 26 символов' }] }], assembly: [] } });
    expect('Метка ровно из 26 символов'.length).toBe(26);
    expect(long.isError).toBe(true); expect(long.text).toMatch(/сократи/);
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'external', id: 'e', label: 'Дизайн экрана оплаты от Анны', who: 'Анна', note: '' }] }], assembly: [] }, OWNER)).toThrow(/сократи/);
    const other = team.createTask({ projectId: project.id, title: 'Чужая' }, OWNER);
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'task', taskId: other.id, label: 'Чужая' }] }], assembly: [] }, OWNER)).toThrow(/не относится к цели/);
    expect(() => team.goals.setLayout(goal.id, { tracks: [{ items: [{ kind: 'task', taskId: a.id, label: 'Схема' }] }], assembly: [{ taskId: a.id, label: 'Схема' }] }, OWNER)).toThrow(/дважды/);
    expect(team.goals.get(goal.id).layout).toBeNull();
  });

  it('counts a subtask without a goal of its own in its parent\'s goal', async () => {
    const { mk, widget, team, project, tool, goal } = setup();
    const parent = mk('Оплата');
    const child = team.createTask({ projectId: project.id, title: 'Чеки', parentId: parent.id }, OWNER);
    expect(widget().counts.total).toBe(2);
    expect((await tool('task_get', { task_id: child.id })).json).toMatchObject({ goal: goal.id });
    // bound to nothing, it is not in any widget
    team.createTask({ projectId: project.id, title: 'Сама по себе' }, OWNER);
    expect(widget().counts.total).toBe(2);
  });

  it('puts every kind of blocker right before the task it holds, and counts what waits on the owner', async () => {
    const { team, db, mk, widget, goal, pm, dev, project } = setup();
    const oleg = createPersona(team, { name: 'Олег', address: '@oleg' });
    const ivan = createPersona(team, { name: 'Иван', channel: 'slack', address: 'U1' });
    const tDecision = mk('Идемпотентность'); const tApproval = mk('API'); const tReply = mk('Эквайринг'); const tSlack = mk('Чеки');
    const tBlocked = mk('Почта'); const tGap = mk('Мониторинг'); const tExternal = mk('Экран оплаты');
    team.decisions.propose({ projectId: project.id, taskId: tDecision.id, agentId: dev.id, title: 'Срок ключа', context: '', options: [{ key: 'A', label: 'сутки' }, { key: 'B', label: 'неделя' }], recommendation: 'A', rationale: '', klass: 'api', reversible: false, importance: 'high', confidence: 0.6, proposedPivotal: true, proposedDecider: { kind: 'owner' } });
    team.gateway.setContact(pm.id, oleg.id, 'approved');
    const pending = await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'status', text: 'API готово', taskId: tApproval.id });
    expect(pending.status).toBe('pending_approval');
    const q = await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'question', text: 'Где тестовый терминал?', taskId: tReply.id });
    expect((await team.gateway.approve(q.id)).status).toBe('sent');
    const slack: Message = { id: 'm_slack', projectId: project.id, direction: 'out', channel: 'slack', agentId: pm.id, personaId: ivan.id, kind: 'question', threadId: 'th_slack', decisionId: null, taskId: tSlack.id, draftText: 'Какой ОФД?', finalText: 'Какой ОФД?', status: 'sent', edited: false, violations: [], externalId: null, rejectReason: null, action: null, createdAt: new Date().toISOString(), sentAt: new Date().toISOString() };
    db.insert('messages', slack);
    team.setTaskStatus(tBlocked.id, 'blocked', { kind: 'agent', id: dev.id }, 'нет SMTP-сервера');
    team.reportGap(dev.id, { what: 'Подключить Sentry', needed: 'доступ к проекту Sentry', taskId: tGap.id });
    team.goals.setLayout(goal.id, { tracks: [{ title: 'Фронт', items: [{ kind: 'external', id: 'ext-design', label: 'Дизайн экрана', who: 'Анна', note: 'обещала к пятнице', holds: tExternal.id }, { kind: 'task', taskId: tExternal.id, label: 'Экран оплаты' }] }], assembly: [] }, OWNER);
    const w = widget();
    expect(lines(w)).toEqual([
      ['!external', 'Экран оплаты:not_started'],
      ['!decision', 'Идемпотентность:not_started'], ['!approval', 'API:not_started'], ['!reply', 'Эквайринг:not_started'], ['!reply', 'Чеки:not_started'],
      ['!blocked', 'Почта:blocked'], ['!gap', 'Мониторинг:not_started'],
    ]);
    const blockers = w.tracks.map((t) => t.items[0]!).filter((x) => x.kind === 'blocker');
    const by = (type: string) => blockers.filter((b) => b.kind === 'blocker' && b.type === type);
    expect(by('decision')[0]).toMatchObject({ holds: tDecision.id, owner: true, href: expect.stringMatching(/^#decision\/d_/) });
    expect(by('approval')[0]).toMatchObject({ holds: tApproval.id, owner: true, messageId: pending.id, text: 'API готово', to: 'Олег' });
    expect(by('reply')).toEqual([expect.objectContaining({ holds: tReply.id, who: 'Олег', canReply: true, messageId: q.id, href: expect.stringMatching(/^#thread\//) }), expect.objectContaining({ holds: tSlack.id, who: 'Иван', canReply: false })]);
    expect(by('blocked')[0]).toMatchObject({ holds: tBlocked.id, note: 'нет SMTP-сервера' });
    expect(by('gap')[0]).toMatchObject({ holds: tGap.id, owner: true, label: 'Подключить Sentry', needed: 'доступ к проекту Sentry' });
    expect(by('external')[0]).toMatchObject({ holds: tExternal.id, who: 'Анна', note: 'обещала к пятнице', owner: false });
    expect(w.counts).toMatchObject({ blockers: 7, owner: 3 });
    expect(team.goals.summaries(project.id).get(goal.id)).toEqual(w.counts);
    // an answer in the thread takes the question off; an approval sends the message
    team.gateway.receive({ replyTo: q.id, text: 'Терминал выдадут завтра' });
    await team.gateway.approve(pending.id);
    expect(widget().counts).toMatchObject({ blockers: 5, owner: 2 });
    // answered some other way: the PM stops waiting, and the question no longer holds the task
    expect(() => team.gateway.settle('m_slack', dev.id, 'Иван ответил в разговоре')).toThrow(/писал не ты/);
    expect(team.gateway.settle('m_slack', pm.id, 'Иван ответил в разговоре').settled).toBe('Иван ответил в разговоре');
    expect(widget().counts).toMatchObject({ blockers: 4, owner: 2 });
  });
});

describe('the owner\'s pause', () => {
  it('keeps the stall reminder and the executor away from a paused task, and shows the pause to the agents', async () => {
    const { team, mk, dev, runtime, tool, executor } = setup();
    const t = mk('Уведомления'); team.assignTask(t.id, dev.id, OWNER); await runtime.settle();
    team.setPause(t.id, 'ждём выбора провайдера', OWNER);
    const later = Date.now() + 11 * 60_000;
    expect(team.nudgeStalled(undefined, undefined, later)).toHaveLength(0);
    expect((await tool('task_get', { task_id: t.id }, dev)).json).toMatchObject({ paused: 'ждём выбора провайдера', status: 'open' });
    expect((await tool('task_list', {}, dev)).json.find((x: { id: string }) => x.id === t.id)).toMatchObject({ paused: 'ждём выбора провайдера' });
    team.recordIntake(t.id, dev.id, true, []);
    await expect(team.exec.start(t.id, dev.id, 'Сделай')).rejects.toThrow(/на паузе у владельца: ждём выбора провайдера/);
    expect(executor.tasks.size).toBe(0);
    // an empty reason lifts the pause; the task is reminded of again
    team.setPause(t.id, '', OWNER);
    expect(team.task(t.id).pausedReason).toBeNull();
    expect(team.events({ taskId: t.id }).map((e) => e.type)).toEqual(expect.arrayContaining(['task.paused', 'task.resumed']));
    expect(team.nudgeStalled(undefined, undefined, Date.now() + 11 * 60_000).map((x) => x.id)).toEqual([t.id]);
  });

  it('is set by an agent only through task_update, and an empty string clears it', async () => {
    const { mk, tool, team } = setup();
    const t = mk('Отчёты');
    expect((await tool('task_update', { task_id: t.id, paused_reason: 'владелец сказал подождать' })).json).toMatchObject({ paused: 'владелец сказал подождать' });
    expect((await tool('task_update', { task_id: t.id, paused_reason: '' })).json.paused).toBeUndefined();
    expect(team.task(t.id).pausedReason).toBeNull();
  });
});

describe('the goal schedule', () => {
  it('appears with the first active goal, once, keeps the owner\'s changes and follows the goals across zero', () => {
    const { team, project, pm, goal } = setup();
    const mine = () => team.schedules.list(project.id).filter((s) => s.title === GOAL_SCHEDULE_TITLE);
    expect(mine()).toEqual([expect.objectContaining({ agentId: pm.id, text: GOAL_SCHEDULE_TEXT, everyMinutes: 90, minMinutes: 30, hours: '09:00-19:00', days: [1, 2, 3, 4, 5], enabled: true })]);
    // the system keeps it, not the owner: it is not counted among the owner's actions
    expect(team.events({ projectId: project.id }).filter((e) => e.type === 'schedule.created').map((e) => e.actorKind)).toEqual(['system']);
    const second = team.goals.create({ projectId: project.id, title: 'Вторая', doneCriterion: '…' }, OWNER);
    expect(mine()).toHaveLength(1);
    // the owner changes it by hand and switches it off: another goal does not undo that
    team.schedules.update(mine()[0]!.id, { everyMinutes: 120, text: 'своё поручение', enabled: false });
    const third = team.goals.create({ projectId: project.id, title: 'Третья', doneCriterion: '…' }, OWNER);
    expect(mine()).toEqual([expect.objectContaining({ everyMinutes: 120, text: 'своё поручение', enabled: false })]);
    team.schedules.update(mine()[0]!.id, { enabled: true });
    team.goals.update(goal.id, { status: 'achieved' }, OWNER);
    team.goals.update(second.id, { status: 'dropped' }, OWNER);
    expect(mine()[0]!.enabled).toBe(true);
    team.goals.update(third.id, { status: 'achieved' }, OWNER);
    expect(mine()[0]!.enabled).toBe(false);
    expect(team.events({ projectId: project.id }).filter((e) => e.type === 'schedule.updated').at(-1)!.actorKind).toBe('system');
    team.goals.create({ projectId: project.id, title: 'Четвёртая', doneCriterion: '…' }, OWNER);
    expect(mine()).toEqual([expect.objectContaining({ enabled: true, everyMinutes: 120, text: 'своё поручение' }) as Schedule]);
  });
});

describe('a person named in another script', () => {
  it('is found by the surname in Latin letters or by the address, and an ambiguous surname is refused', () => {
    const { team } = setup();
    const olia = createPersona(team, { name: 'Оля Спренчан', channel: 'slack', address: 'U056' });
    createPersona(team, { name: 'Артём Кудряшов' }); createPersona(team, { name: 'Артём Гнатюк' }); createPersona(team, { name: 'Dmytro Hnatiuk' });
    expect(team.personaByName('Olha Sprenchan').id).toBe(olia.id);
    expect(team.personaByName('U056').id).toBe(olia.id);
    expect(team.personaByName('Оля').id).toBe(olia.id);
    expect(() => team.personaByName('Гнатюк Дмитрий')).toThrow(/неоднозначна/);   // Гнатюк and Hnatiuk are one surname
    expect(() => team.personaByName('Max Pelishko')).toThrow(/не найдена/);
  });
});
