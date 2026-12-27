import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { OWNER } from '../src/team.js';

describe('a task the owner paused is not handed to the lead for assignment', () => {
  const setup = () => {
    const c = makeTeam();
    const project = createProject(c.team, { name: 'Заказы', goal: 'Сервис заказов', executor: 'fake', repoPath: process.cwd(), start: false });
    const lead = c.team.lead(project.id)!;
    const assignWakes = () => c.team.db.all<{ agentId: string }>('wakeups', "reason = 'tasks_to_assign'").filter((w) => w.agentId === lead.id).length;
    const clear = () => c.team.db.run("DELETE FROM wakeups WHERE reason = 'tasks_to_assign'");
    return { c, project, lead, assignWakes, clear };
  };

  it('paused tasks are left out of the list, and alone they wake no one', () => {
    const { c, project, assignWakes, clear } = setup();
    const t = c.team.createTask({ projectId: project.id, title: 'На паузе' }, OWNER);
    c.team.setPause(t.id, 'до Нового года не начинать', OWNER);
    expect(c.team.toAssign(project.id).map((x) => x.id)).toEqual([]);
    clear();
    // another task finished: the dependents' check runs, and the paused task alone is no reason to wake the lead
    const other = c.team.createTask({ projectId: project.id, title: 'Готовая', assigneeId: c.team.agentsByRole(project.id, 'developer')[0]!.id }, OWNER);
    c.team.releaseDependents(other.id);
    expect(assignWakes()).toBe(0);
    const free = c.team.createTask({ projectId: project.id, title: 'Свободная' }, OWNER);
    expect(c.team.toAssign(project.id).map((x) => x.id)).toEqual([free.id]);
    expect(assignWakes()).toBe(1);
  });

  it('a lifted pause puts the task back in the list; lifting by itself wakes no one, as before', () => {
    const { c, project, assignWakes, clear } = setup();
    const t = c.team.createTask({ projectId: project.id, title: 'На паузе' }, OWNER);
    c.team.setPause(t.id, 'подождать', OWNER);
    clear();
    c.team.setPause(t.id, null, OWNER);
    expect(c.team.toAssign(project.id).map((x) => x.id)).toEqual([t.id]);
    expect(assignWakes()).toBe(0);
  });
});
