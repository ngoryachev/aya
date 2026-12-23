import { describe, expect, it } from 'vitest';
import { FakeGithub, FakeSlack, makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { SlackConnector } from '../src/connector.js';

const T0 = new Date(2026, 11, 1, 10, 0);   // a Tuesday

function setup() {
  const c = makeTeam();
  c.runtime.stop();
  const p = createProject(c.team, { name: 'Наблюдения', goal: 'x', executor: 'fake', start: false, team: [{ alias: 'Рита', role: 'pm' }] });
  const pm = c.team.agentByAlias(p.id, 'Рита');
  const gh = new FakeGithub(); c.team.schedules.io = { gh: gh.gh };
  const slack = new FakeSlack(); c.team.gateway.channels.set('slack', slack as never);
  const tick = async (at: Date) => { const n = c.team.schedules.tick(at); await c.team.schedules.idle(); return n; };
  const wakes = () => c.team.db.query<{ n: number }>("SELECT count(*) n FROM wakeups WHERE reason = 'watch'")[0].n;
  return { ...c, p, pm, gh, slack, tick, wakes };
}

describe('a watcher switched off while it polls', () => {
  it('wakes nobody, keeps the changed source\'s old snapshot, and tells the change once it is on again', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'GH', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    const before = JSON.stringify(c.team.schedules.state(s.id)!.state['github:acme/app']);
    c.gh.prs = [{ number: 7, title: 'Экран входа', checks: { build: 'FAILURE' } }];
    // the owner switches it off while the GitHub query is under way
    const inner = c.gh.gh;
    c.team.schedules.io = { gh: async (q, v, u) => { c.team.schedules.update(s.id, { enabled: false }, T0); return inner(q, v, u); } };
    await c.tick(new Date(T0.getTime() + 15 * 60_000));
    expect(c.wakes()).toBe(0);
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    expect(JSON.stringify(c.team.schedules.state(s.id)!.state['github:acme/app'])).toBe(before);
    c.team.schedules.io = { gh: inner };
    c.team.schedules.update(s.id, { enabled: true }, new Date(T0.getTime() + 20 * 60_000));
    await c.tick(new Date(c.team.schedules.get(s.id).nextRunAt!));
    expect(c.wakes()).toBe(1);
    const w = c.team.db.query<{ payload: string }>("SELECT payload FROM wakeups WHERE reason = 'watch'")[0];
    expect(JSON.parse(w.payload).changes.join('\n')).toMatch(/build/);
    // and it is not told a second time
    await c.tick(new Date(c.team.schedules.get(s.id).nextRunAt!));
    expect(c.wakes()).toBe(1);
  });
});

describe('the Slack connector\'s thread reads', () => {
  const parent = (ts: string) => `=== THREAD PARENT MESSAGE ===\nFrom: Оля (U0OLGA001)\nMessage TS: ${ts}\n> начало`;
  const reply = (ts: string, i: number, n: number) => `--- Reply ${i} of ${n} ---\nFrom: Петя (U0PETR001)\nMessage TS: ${ts}\n> ответ`;
  it('a thread with only its first message is quiet; an unread next page of a thread is no gap and gives what was read', async () => {
    const run = async () => ({ calls: [
      { tool: 'slack_read_thread', input: { channel_id: 'C0REVIEW1', message_ts: '1796000000.000100', oldest: '1797000000.000000' }, output: parent('1796000000.000100'), isError: false },
      { tool: 'slack_read_thread', input: { channel_id: 'C0REVIEW2', message_ts: '1796000000.000100', oldest: '1797000000.000000' }, output: `${parent('1796000000.000100')}\n${reply('1797000100.000100', 1, 2)}\nnext_cursor: dGVzdDI=`, isError: false },
    ] });
    const res = await new SlackConnector({ session: run as never }).history([
      { key: 'q', channel: 'C0REVIEW1', thread: '1796000000.000100', oldest: '1797000000.000000' },
      { key: 'p', channel: 'C0REVIEW2', thread: '1796000000.000100', oldest: '1797000000.000000' },
    ]);
    expect([res[0]!.error, res[0]!.messages, res[0]!.gap]).toEqual([undefined, [], undefined]);
    expect([res[1]!.error, res[1]!.gap, res[1]!.messages!.map((m) => m.ts)]).toEqual([undefined, undefined, ['1797000100.000100']]);
  });
});
