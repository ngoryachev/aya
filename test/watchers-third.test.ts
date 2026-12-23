import { describe, expect, it } from 'vitest';
import { FakeSlack, makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';

function setup() {
  const c = makeTeam();
  c.runtime.stop();
  const p = createProject(c.team, { name: 'Наблюдения', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }] });
  const pm = c.team.agentByAlias(p.id, 'Рита');
  const slack = new FakeSlack(); c.team.gateway.channels.set('slack', slack as never);
  const tool = (name: string) => toolsFor('pm', []).find((t) => t.name === name)!;
  const run = async (name: string, args: Record<string, unknown>) => callTool(tool(name), { team: c.team, agent: pm }, args);
  return { ...c, p, pm, slack, run };
}

describe('watchers: third pass', () => {
  it('a watcher refused once, then approved with new sources and later switched off by the owner, is not listed as refused', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const out = JSON.parse((await c.run('watch_set', { title: 'Внешний PM', text: 'Ответь внешнему PM', every_minutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1', from: 'U0EXTPM01' }] })).text);
    c.team.gateway.reject(out.pending_approval, 'не этот канал');
    // the agent changes the channel; the owner lets this one through
    const again = JSON.parse((await c.run('routine_watch', { id: out.id, sources: [{ kind: 'slack', channel: 'C0EXTERN2', from: 'U0EXTPM01' }] })).text);
    expect(again.pending_approval).toBeTruthy();
    await c.team.gateway.approve(again.pending_approval);
    expect(c.team.schedules.get(out.id).enabled).toBe(true);
    // later the owner switches it off in the console: nothing was refused, the last read request was approved
    c.team.schedules.update(out.id, { enabled: false }, new Date(), { kind: 'owner' } as never);
    const list = JSON.parse((await c.run('routine_list', {})).text) as { id: string; watch?: { off?: string } }[];
    const row = list.find((x) => x.id === out.id);
    expect(row?.watch?.off).toBeUndefined();
  });
});
