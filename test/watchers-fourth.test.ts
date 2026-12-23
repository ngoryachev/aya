import { describe, expect, it } from 'vitest';
import { FakeGithub, FakeSlack, makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { createHttpApp, ensureToken } from '../src/http.js';

const T0 = new Date(2026, 11, 1, 10, 0);   // a Tuesday

function setup() {
  const c = makeTeam();
  c.runtime.stop();
  const p = createProject(c.team, { name: 'Наблюдения', goal: 'x', executor: 'fake', start: false, trackerProject: 'APP', team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Тим', role: 'techlead', boss: 'Рита' }] });
  const pm = c.team.agentByAlias(p.id, 'Рита');
  const gh = new FakeGithub(); c.team.schedules.io = { gh: gh.gh };
  const slack = new FakeSlack(); c.team.gateway.channels.set('slack', slack as never);
  const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  const tick = async (at: Date) => { const n = c.team.schedules.tick(at); await c.team.schedules.idle(); return n; };
  return { ...c, p, pm, gh, slack, call, tick };
}

describe('PATCH /api/schedules/:id with timing and sources together', () => {
  it('a source that cannot be read changes nothing, the title and timing included', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'GH', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    c.gh.fail = 'нет доступа';
    const r = await c.call('PATCH', `/schedules/${s.id}`, { title: 'Новое имя', everyMinutes: 30, sources: [{ kind: 'github', repo: 'acme/other' }] });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const after = c.team.schedules.get(s.id);
    expect(after.sources).toEqual([{ kind: 'github', repo: 'acme/app' }]);
    expect([after.title, after.everyMinutes]).toEqual(['GH', 15]);
  });
});

describe('a watcher switched off while its standing Slack read waits', () => {
  it('switched on again by the owner, it does not read the unapproved channel without a new request', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Внешний PM', text: 'Ответь внешнему PM', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1' }] }, T0);
    expect(c.team.gateway.pendingWatch(s.id)).toBeTruthy();
    expect((await c.call('PATCH', `/schedules/${s.id}`, { enabled: false })).status).toBe(200);
    const on = await c.call('PATCH', `/schedules/${s.id}`, { enabled: true });
    await c.tick(new Date(Date.now() + 60 * 60_000));
    const read = c.slack.batches.flat().some((r) => r.channel === 'C0EXTERN1');
    // either enabling is refused / asks again, or nothing is read before an approval
    expect(read && on.status === 200 && !c.team.gateway.pendingWatch(s.id)).toBe(false);
  });
});

describe('PATCH /api/schedules/:id: enabled and a new Slack source together', () => {
  it('either applies the whole patch or stores nothing', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'GH', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    const r = await c.call('PATCH', `/schedules/${s.id}`, { enabled: true, title: 'Внешний PM', sources: [{ kind: 'slack', channel: 'C0EXTERN1' }] });
    const after = c.team.schedules.get(s.id);
    if (r.status >= 400) {
      // refused: nothing of the patch is stored, no request is filed
      expect(after.sources).toEqual([{ kind: 'github', repo: 'acme/app' }]);
      expect(c.team.gateway.pendingWatch(s.id)).toBeUndefined();
    } else {
      expect(after.title).toBe('Внешний PM');
      expect(after.sources).toEqual([{ kind: 'slack', channel: 'C0EXTERN1' }]);
    }
  });
});
