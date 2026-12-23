import { describe, expect, it } from 'vitest';
import { FakeGithub, FakeSlack, makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { MockTracker } from '../src/gateway.js';
import type { Wakeup } from '../src/types.js';

const T0 = new Date(2026, 11, 1, 10, 0);   // a Tuesday
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

function setup() {
  const c = makeTeam();
  c.runtime.stop();
  const p = createProject(c.team, { name: 'Наблюдения', goal: 'x', executor: 'fake', start: false, trackerProject: 'APP', team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Тим', role: 'techlead', boss: 'Рита' }] });
  const pm = c.team.agentByAlias(p.id, 'Рита'); const lead = c.team.agentByAlias(p.id, 'Тим');
  const gh = new FakeGithub(); c.team.schedules.io = { gh: gh.gh };
  const slack = new FakeSlack(); c.team.gateway.channels.set('slack', slack as never);
  const tracker = c.team.gateway.tracker as MockTracker;
  const watches = (agentId = pm.id) => c.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = 'watch' ORDER BY created_at", agentId);
  const tick = async (at: Date) => { const n = c.team.schedules.tick(at); await c.team.schedules.idle(); return n; };
  const tool = (role: string, name: string) => toolsFor(role, []).find((t) => t.name === name)!;
  return { ...c, p, pm, lead, gh, slack, tracker, watches, tick, tool };
}

describe('watchers: second pass', () => {
  it('an issue edited out of a scoped JQL query (not aged out) is told to the agent, not dropped silently', async () => {
    const c = setup();
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Экран входа', status: 'In Progress' });
    c.tracker.create({ key: 'APP-2', project: 'APP', title: 'Профиль', status: 'In Progress' });
    // a team scope: one component of the project
    await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Jira', text: 'Разбери задачи', everyMinutes: 15, sources: [{ kind: 'tracker', jql: 'project = APP AND component = Mobile' }] }, T0);
    // APP-1 is moved to another component: its status and comments stay, it is edited, and it leaves the query
    c.db.run("UPDATE tracker_issues SET updated_at = '2026-12-01T10:05:00.000Z' WHERE key = 'APP-1'");
    const two = (await c.tracker.get('APP-2'))!;
    c.tracker.search = async () => [{ key: 'APP-2', title: two.title, status: two.status, updatedAt: two.updatedAt, comments: 0 }];
    await c.tick(min(15));
    const changes = ((c.watches()[0]?.payload.changes as string[] | undefined) ?? []).join('\n');
    expect(changes).toMatch(/APP-1/);
  });

  it('a queued failure wake whose source recovers with nothing new does not wake the agent with an empty prompt', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    c.gh.fail = 'gh: недоступно';
    for (const m of [15, 30, 45]) await c.tick(min(m));
    expect(c.watches(c.lead.id).filter((w) => w.status === 'queued')).toHaveLength(1);
    c.gh.fail = null;   // back, and nothing changed meanwhile
    await c.tick(min(60));
    for (const w of c.watches(c.lead.id).filter((x) => x.status === 'queued')) {
      const p = w.payload as { changes?: string[]; error?: string };
      // a wake that is still queued must still say something: a change or the failure
      expect(Boolean(p.changes?.length) || Boolean(p.error)).toBe(true);
    }
  });

  it('a watcher whose Slack read was refused and then switched off with routine_off leaves the list', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const r = await callTool(c.tool('pm', 'watch_set'), { team: c.team, agent: c.pm }, { title: 'Внешний PM', text: 'Ответь внешнему PM', every_minutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1', from: 'U0EXTPM01' }] });
    const out = JSON.parse(r.text);
    c.team.gateway.reject(out.pending_approval, 'не надо');
    const list = async () => JSON.parse((await callTool(c.tool('pm', 'routine_list'), { team: c.team, agent: c.pm }, {})).text) as { id: string }[];
    expect((await list()).map((x) => x.id)).toContain(out.id);
    // the agent follows the hint and switches it off
    const off = await callTool(c.tool('pm', 'routine_off'), { team: c.team, agent: c.pm }, { id: out.id });
    expect(off.isError).toBe(false);
    expect((await list()).map((x) => x.id)).not.toContain(out.id);
  });
});
