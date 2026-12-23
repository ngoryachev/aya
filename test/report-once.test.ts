import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { OWNER } from '../src/team.js';

function setup() {
  const c = makeTeam();
  const project = createProject(c.team, { name: 'Заказы', goal: 'Сервис заказов', executor: 'fake', repoPath: process.cwd(), start: false });
  const pm = c.team.pm(project.id)!; const dev = c.team.agentsByRole(project.id, 'developer')[0]!;
  const task = c.team.createTask({ projectId: project.id, title: 'Картинки отдают 503' }, OWNER);
  const report = async (agent: typeof pm, args: Record<string, unknown>) => {
    const t = toolsFor(c.team.role(agent.roleId).name, []).find((x) => x.name === 'owner_report')!;
    const r = await callTool(t, { team: c.team, agent }, args);
    try { return JSON.parse(r.text); } catch { return r.text; }
  };
  const reports = () => c.team.openReports(project.id).map((r) => r.payload);
  return { ...c, project, pm, dev, task, report, reports };
}

describe('one matter reaches the owner once', () => {
  it('holds back a second report on the same task and gives the agent what is already there', async () => {
    const { pm, dev, task, report, reports } = setup();
    expect(await report(dev, { text: 'Команда потеряла доступ к серверу', task_id: task.id })).toBe('Передано владельцу.');
    const again = await report(pm, { text: 'Команда потеряла доступ к серверу, пересказываю', task_id: task.id });
    expect(again.not_sent).toBe(true);
    expect(again.already.reports).toMatchObject([{ from: dev.alias, text: 'Команда потеряла доступ к серверу' }]);
    expect(reports()).toEqual([{ text: 'Команда потеряла доступ к серверу' }]);
  });

  it('lets an addition and a new matter through, marked as such', async () => {
    const { pm, dev, task, report, reports } = setup();
    await report(dev, { text: 'Команда потеряла доступ к серверу', task_id: task.id });
    const held = await report(pm, { text: 'Доступа нет и у второго ключа', task_id: task.id });
    const rid = held.already.reports[0].report_id;
    expect(await report(pm, { text: 'Доступа нет и у второго ключа', task_id: task.id, addition_to: rid })).toBe('Передано владельцу дополнением.');
    expect(await report(pm, { text: 'Задачу закрыли без правок кода', task_id: task.id, new_matter: true })).toBe('Передано владельцу.');
    expect(reports()).toEqual([{ text: 'Задачу закрыли без правок кода' }, { text: 'Доступа нет и у второго ключа', additionTo: rid }, { text: 'Команда потеряла доступ к серверу' }]);
  });

  it('holds back a report on a task with an open escalation, and lets it through once the escalation is closed', async () => {
    const { team, pm, dev, task, report, reports } = setup();
    const g = team.reportGap(dev.id, { what: 'Прочитать лог на сервере', needed: 'доступа по ssh', taskId: task.id }).gap;
    const held = await report(pm, { text: 'Нет доступа к серверу', task_id: task.id });
    expect(held).toMatchObject({ not_sent: true, already: { escalation: { id: g.id }, reports: [] } });
    team.closeGap(g.id, 'ключ вернули', OWNER);
    expect(await report(pm, { text: 'Нет доступа к серверу', task_id: task.id })).toBe('Передано владельцу.');
    expect(reports()).toHaveLength(1);
  });

  it('does not count a settled report, nor reports without a task', async () => {
    const { team, project, pm, dev, task, report } = setup();
    await report(dev, { text: 'Команда потеряла доступ к серверу', task_id: task.id });
    team.settleReport(team.openReports(project.id)[0]!.id, OWNER);
    expect(await report(pm, { text: 'Снова нет доступа к серверу', task_id: task.id })).toBe('Передано владельцу.');
    expect(await report(pm, { text: 'Заказчик перенёс срок' })).toBe('Передано владельцу.');
    expect(await report(dev, { text: 'Заказчик перенёс срок' })).toBe('Передано владельцу.');
  });
});
