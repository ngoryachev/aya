import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { OWNER } from '../src/team.js';
import { createProject } from '../src/seed.js';
import { newId, now } from '../src/db.js';
import type { Message } from '../src/types.js';

describe('an agent\'s own routines', () => {
  it('sets a daily routine, lists it with its reminders, and turns off only its own', async () => {
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Дима', role: 'developer', boss: 'Рита' }] });
    const rita = c.team.agentByAlias(p.id, 'Рита'); const dima = c.team.agentByAlias(p.id, 'Дима');
    const tool = (n: string) => toolsFor('pm', []).find((t) => t.name === n)!;
    const set = await callTool(tool('routine_set'), { team: c.team, agent: rita }, { title: 'Утренняя сводка', text: 'Пришли владельцу сводку на день', at: '09:00', days: [1, 2, 3, 4, 5] });
    expect(set.isError).toBe(false);
    const id = JSON.parse(set.text).routine as string;
    const s = c.team.schedules.list(p.id).find((x) => x.id === id)!;
    expect([s.at, s.days, !!s.once, !!s.enabled]).toEqual(['09:00', [1, 2, 3, 4, 5], false, true]);
    expect(c.team.events({ limit: 5 }).find((e) => e.type === 'schedule.created')!.actorId).toBe(rita.id);
    expect((await callTool(tool('routine_set'), { team: c.team, agent: rita }, { title: 'Плохо', text: 'без времени суток', at: '9 утра' })).isError).toBe(true);
    await callTool(tool('remind_me'), { team: c.team, agent: rita }, { when: new Date(Date.now() + 3_600_000).toISOString(), title: 'Разово', text: 'Проверить один раз потом' });
    const list = JSON.parse((await callTool(tool('routine_list'), { team: c.team, agent: rita }, {})).text) as { id: string; title: string }[];
    expect(list.map((x) => x.title).sort()).toEqual(['Разово', 'Утренняя сводка']);
    expect((await callTool(tool('routine_off'), { team: c.team, agent: dima }, { id })).isError).toBe(true);   // not his
    expect((await callTool(tool('routine_off'), { team: c.team, agent: rita }, { id })).isError).toBe(false);
    expect(c.team.schedules.list(p.id).find((x) => x.id === id)!.enabled).toBeFalsy();

    // one interval within working hours instead of the same thing at every hour
    const hourly = JSON.parse((await callTool(tool('routine_set'), { team: c.team, agent: rita }, { title: 'Сверка звонков', text: 'Сверить календарь и будильники', every_minutes: 60, hours: '09:00-21:00', days: [1, 2, 3, 4, 5] })).text);
    const hs = c.team.schedules.list(p.id).find((x) => x.id === hourly.routine)!;
    expect(hs).toMatchObject({ everyMinutes: 60, hours: '09:00-21:00', at: null, days: [1, 2, 3, 4, 5] });
    expect((await callTool(tool('routine_set'), { team: c.team, agent: rita }, { title: 'Ни то ни другое', text: 'нет ни времени, ни интервала' })).isError).toBe(true);
  });
});

describe('an agent\'s own open decisions', () => {
  it('replaces one with a better asked question and withdraws one that is no longer needed, but not someone else\'s or a taken one', async () => {
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Дима', role: 'developer', boss: 'Рита' }] });
    const rita = c.team.agentByAlias(p.id, 'Рита'); const dima = c.team.agentByAlias(p.id, 'Дима');
    const tool = (n: string) => toolsFor('pm', []).find((t) => t.name === n)!;
    const ask = (title: string, extra: Record<string, unknown> = {}) => callTool(tool('decision_propose'), { team: c.team, agent: rita }, { title, context: 'Поездка, которую не завершили, засчитывает простой.', options: [{ key: 'A', label: 'Завершать на последней точке' }, { key: 'B', label: 'Не делать сейчас' }], recommendation: 'A', rationale: 'x', klass: 'process', reversible: true, importance: 'medium', confidence: 0.6, proposed_pivotal: false, proposed_decider: { kind: 'owner' }, ignore_precedents: true, ...extra });
    const first = JSON.parse((await ask('Как убрать простой поездки')).text).decision.id as string;
    const second = JSON.parse((await ask('Как убрать простой поездки (по тексту ревьюера)', { replaces: first })).text).decision.id as string;
    expect(c.team.decisions.get(first).status).toBe('cancelled');
    expect(c.team.decisions.get(second).status).not.toBe('cancelled');
    expect((await callTool(tool('decision_withdraw'), { team: c.team, agent: dima }, { decision_id: second, why: 'не моё' })).isError).toBe(true);
    expect((await callTool(tool('decision_withdraw'), { team: c.team, agent: rita }, { decision_id: first, why: 'уже снято' })).isError).toBe(true);
    expect((await callTool(tool('decision_withdraw'), { team: c.team, agent: rita }, { decision_id: second, why: 'вопрос отпал' })).isError).toBe(false);
    expect(c.team.decisions.get(second).status).toBe('cancelled');
  });
});

describe('an agent\'s own drafts', () => {
  it('withdraws its draft still waiting for the owner, but not someone else\'s or one already gone', async () => {
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Дима', role: 'developer', boss: 'Рита' }] });
    const rita = c.team.agentByAlias(p.id, 'Рита'); const dima = c.team.agentByAlias(p.id, 'Дима');
    const tool = toolsFor('pm', []).find((t) => t.name === 'message_withdraw')!;
    const draft = (status: Message['status']) => {
      const m: Message = { id: newId('m'), projectId: p.id, direction: 'out', channel: 'slack', agentId: rita.id, personaId: null, kind: 'question', threadId: null, decisionId: null, taskId: null, draftText: 'Ждём ответа?', finalText: null, status, edited: false, violations: [], externalId: null, rejectReason: null, action: null, createdAt: now(), sentAt: null };
      c.team.db.insert('messages', m); return m.id;
    };
    const waiting = draft('pending_approval'); const sent = draft('sent');
    expect((await callTool(tool, { team: c.team, agent: dima }, { message_id: waiting, why: 'не моё' })).isError).toBe(true);
    expect((await callTool(tool, { team: c.team, agent: rita }, { message_id: sent, why: 'уже ушло' })).isError).toBe(true);
    expect((await callTool(tool, { team: c.team, agent: rita }, { message_id: waiting, why: 'человек уже ответил' })).isError).toBe(false);
    const m = c.team.db.get<Message>('messages', waiting)!;
    expect(m.status).toBe('rejected'); expect(m.rejectReason).toContain('человек уже ответил');
  });
});

describe('a goal\'s board kept live', () => {
  it('tells the PM when something about a goal changes, once while it waits, and not about its own steps or work outside goals', async () => {
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Дима', role: 'developer', boss: 'Рита' }] });
    const rita = c.team.agentByAlias(p.id, 'Рита');
    const owner = { kind: 'owner' as const };
    const g = c.team.goals.create({ projectId: p.id, title: 'v2', doneCriterion: 'v2 отправлена' }, owner);
    const inGoal = c.team.createTask({ projectId: p.id, title: 'Пейвол' }, owner); c.team.updateTask(inGoal.id, { goalId: g.id }, owner);
    const outside = c.team.createTask({ projectId: p.id, title: 'Опечатка' }, owner);
    const woke = () => c.team.db.all<{ payload: { goalId: string } }>('wakeups', "agent_id = ? AND reason = 'goal_changed'", rita.id);
    c.team.setTaskStatus(outside.id, 'blocked', owner, 'ждём');
    expect(woke()).toHaveLength(0);
    c.team.setTaskStatus(inGoal.id, 'blocked', { kind: 'agent', id: rita.id }, 'её шаг');
    expect(woke()).toHaveLength(0);
    c.team.setTaskStatus(inGoal.id, 'open', owner);
    c.team.setTaskStatus(inGoal.id, 'blocked', owner, 'ждём инстанс');
    expect(woke()).toHaveLength(1);
    expect(woke()[0]!.payload.goalId).toBe(g.id);
  });
});

describe('work without code', () => {
  it('is closed by the agent with what it ended in, and frees what waited for it; work with code is not', async () => {
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Майя', role: 'pm' }, { alias: 'Артём', role: 'architect', boss: 'Майя' }] });
    const artem = c.team.agentByAlias(p.id, 'Артём');
    const design = c.team.createTask({ projectId: p.id, title: 'Проект архитектуры', assigneeId: artem.id }, { kind: 'owner' });
    const build = c.team.createTask({ projectId: p.id, title: 'Реализация', dependsOn: [design.id] }, { kind: 'owner' });
    const coded = c.team.createTask({ projectId: p.id, title: 'С кодом' }, { kind: 'owner' });
    c.team.db.update('tasks', coded.id, { prUrl: 'https://example.test/pr/1' });
    const update = (args: unknown) => callTool(toolsFor('architect', []).find((t) => t.name === 'task_update')!, { team: c.team, agent: artem }, args);

    expect((await update({ task_id: design.id, status: 'done' })).text).toContain('чем закончена работа');
    expect((await update({ task_id: coded.id, status: 'done', note: 'готово' })).text).toContain('закрывают слияние и приёмка');
    const r = await update({ task_id: design.id, status: 'done', note: 'проект принят владельцем, решение d_1' });
    expect(r.isError).toBe(false);
    expect(c.team.task(design.id).status).toBe('done');
    expect(c.team.task(coded.id).status).toBe('open');
    expect(c.team.events({ limit: 20 }).find((e) => e.type === 'task.status' && e.taskId === design.id)!.summary).toContain('проект принят владельцем');
    expect(c.team.deps(build.id)).toEqual([design.id]);
  });
});

describe('escalations', () => {
  it('are closed by their author or the PM, and the one who closed it is not woken', async () => {
    const c = makeTeam();
    const p = createProject(c.team, { name: 'Своё', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Майя', role: 'pm' }, { alias: 'Тимур', role: 'techlead', boss: 'Майя' }, { alias: 'Дима', role: 'developer', boss: 'Тимур' }] });
    const maya = c.team.agentByAlias(p.id, 'Майя'); const timur = c.team.agentByAlias(p.id, 'Тимур'); const dima = c.team.agentByAlias(p.id, 'Дима');
    const g1 = c.team.reportGap(timur.id, { what: 'Закрыть служебную задачу', needed: 'перехода в done без PR' }).gap;
    const g2 = c.team.reportGap(timur.id, { what: 'Приложить файл к тикету', needed: 'вложений в tracker_update' }).gap;
    const close = (agent: typeof maya, escalation_id: string) => callTool(toolsFor(c.team.role(agent.roleId).name, []).find((t) => t.name === 'escalation_close')!, { team: c.team, agent }, { escalation_id, note: 'теперь есть инструмент, сделано' });
    expect((await close(dima, g1.id)).text).toContain('не твоя эскалация');
    expect((await close(timur, g1.id)).isError).toBe(false);
    expect((await close(maya, g2.id)).isError).toBe(false);
    expect(c.team.gaps(p.id, 'open')).toHaveLength(0);
    expect(c.team.db.all<{ agentId: string }>('wakeups', "reason = 'gap_closed'").map((x) => x.agentId)).toEqual([timur.id]);
  });

  it('go to the owner\'s assistant at once, not to the owner, with additions and a cap, and his answer wakes the agent as not the owner\'s word', async () => {
    const c = makeTeam(); const sent: string[] = []; const toAssistant: string[] = [];
    const { OwnerNotifier } = await import('../src/notify.js');
    const n = new OwnerNotifier(c.team, { send: async (t) => { sent.push(t); } }, 'http://aya.test', 60_000);
    const work = createProject(c.team, { name: 'Работа', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Майя', role: 'pm' }, { alias: 'Тимур', role: 'techlead', boss: 'Майя' }] });
    const maya = c.team.agentByAlias(work.id, 'Майя'); const timur = c.team.agentByAlias(work.id, 'Тимур');

    // with no assistant the owner hears of it as before
    c.team.reportGap(maya.id, { what: 'Ответить в чужой тред', needed: 'инструмента ответа в тред' });
    await n.flush(); expect(sent.join('\n')).toContain('команде нечем сделать');

    c.team.escalation = async (t) => { toAssistant.push(t); }; sent.length = 0;
    const task = c.team.createTask({ projectId: work.id, title: 'Ревью чужого PR' }, OWNER);
    const r = await callTool(toolsFor('techlead', []).find((t) => t.name === 'escalate')!, { team: c.team, agent: timur }, { what: 'Запустить ревью PR без публикации', needed: 'инструмента запуска ревью', task_id: task.id });
    expect(r.isError).toBe(false);
    await n.flush(); expect(sent.join('\n')).not.toContain('команде нечем сделать');
    expect(toAssistant).toHaveLength(1);
    expect(toAssistant[0]).toMatch(/^\[aya\] эскалация g_/);
    expect(toAssistant[0]).toContain('Проект «Работа», Тимур'); expect(toAssistant[0]).toContain(task.id); expect(toAssistant[0]).toContain('инструмента запуска ревью');
    expect(c.team.db.all('wakeups', "reason = 'gap_triage'")).toHaveLength(0);

    // a second word on the same task is no new record: it goes to the assistant as an addition
    const again = c.team.reportGap(maya.id, { what: 'Ответ ассистенту: PR #12', needed: 'репозиторий app, ветка v2', taskId: task.id });
    expect(again.added).toBe(false); expect(c.team.gaps(work.id, 'open')).toHaveLength(2);
    expect(toAssistant[1]).toContain(`дополнение к эскалации ${again.gap.id}`); expect(toAssistant[1]).toContain('PR #12');

    // his answer wakes the agent, and the agent is told whose word it is
    const w = c.team.assistantNote(timur.id, 'Инструмент executor_review, вызови его с номером PR');
    expect(w?.reason).toBe('assistant_note');
    const prompt = c.runtime.wakePrompt(w!);
    expect(prompt).toContain('Ассистент владельца'); expect(prompt).toContain('это не слово владельца'); expect(prompt).toContain('executor_review');

    // a looping agent does not flood him: past the hourly cap the records stay, unsent
    c.team.escalationsPerHour = 2; toAssistant.length = 0;
    for (let i = 0; i < 3; i++) c.team.reportGap(maya.id, { what: `Дело без инструмента номер ${i}`, needed: 'инструмента для этого дела' });
    expect(toAssistant).toHaveLength(0);
    expect(c.team.gaps(work.id, 'open')).toHaveLength(5);

    // a send that failed is told in the feed
    c.team.escalationsPerHour = 100; c.team.escalation = async () => { throw new Error('бот недоступен'); };
    c.team.reportGap(timur.id, { what: 'Ещё одно дело без инструмента', needed: 'инструмента для дела' });
    await new Promise((res) => setTimeout(res, 0));
    expect(c.team.events({ limit: 5 }).some((e) => e.type === 'gateway.error' && e.summary.includes('не ушла ассистенту'))).toBe(true);
    n.close();
  });
});
