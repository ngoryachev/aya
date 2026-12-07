import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';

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
