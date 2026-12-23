import { describe, expect, it } from 'vitest';
import { FakeGithub, FakeSlack, makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { MockTracker } from '../src/gateway.js';
import { OWNER } from '../src/team.js';
import type { WatchSource, Wakeup } from '../src/types.js';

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
  const events = (type: string) => c.team.events({ limit: 2000 }).filter((e) => e.type === type);
  return { ...c, p, pm, lead, gh, slack, tracker, watches, tick, events };
}

describe('watchers: edge cases', () => {
  it('one source failing does not hide a change found in another; the failing one keeps its snapshot', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Баг', status: 'Open' });
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Двое', text: 'Разбери', everyMinutes: 60, minMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }, { kind: 'tracker', keys: ['APP-1'] }] }, T0);
    const ghSnap = JSON.stringify(c.team.schedules.state(s.id)!.state['github:acme/app']);
    c.gh.fail = 'gh: HTTP 500';
    c.gh.prs[0]!.comments = 2;
    await c.tracker.update('APP-1', { status: 'Done' });
    await c.tick(min(60));
    const w = c.watches();
    expect(w).toHaveLength(1);
    expect((w[0]!.payload.changes as string[]).join('\n')).toMatch(/APP-1 «Баг»: Open → Done/);
    const st = c.team.schedules.state(s.id)!;
    expect(JSON.stringify(st.state['github:acme/app'])).toBe(ghSnap);
    expect(st.errors).toBe(1);
    expect(st.error).toMatch(/GitHub acme\/app/);
    expect(c.events('watch.failed')).toHaveLength(1);
    // the GitHub change hidden behind the failure arrives once it recovers
    c.gh.fail = null;
    c.db.run("UPDATE wakeups SET status = 'done'");
    await c.tick(min(120));
    expect((c.watches().at(-1)!.payload.changes as string[])).toEqual(['acme/app PR #7 «Экран входа»: +2 комментария']);
  });

  it('a watcher removed while its poll is under way leaves no snapshot and wakes nobody', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const inner = c.gh.gh;
    c.team.schedules.io = { gh: async (q, v, u) => { await gate; return inner(q, v, u); } };
    c.gh.prs[0]!.comments = 3;
    c.team.schedules.tick(min(15));
    c.team.schedules.remove(s.id);
    release();
    await c.team.schedules.idle();
    expect(c.db.query('SELECT * FROM watch_state')).toHaveLength(0);
    expect(c.watches(c.lead.id)).toHaveLength(0);
  });

  it('the error wake joins a change wake still queued: one wakeup, both the changes and the failure', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Баг', status: 'Open' });
    await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Двое', text: 'Разбери', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }, { kind: 'tracker', keys: ['APP-1'] }] }, T0);
    c.gh.fail = 'gh: HTTP 502';
    await c.tracker.update('APP-1', { status: 'Review' });
    await c.tick(min(15));
    await c.tick(min(30));
    await c.tick(min(45));
    const w = c.watches();
    expect(w).toHaveLength(1);
    expect(w[0]!.payload).toMatchObject({ errors: 3 });
    expect((w[0]!.payload.changes as string[]).join('\n')).toMatch(/Open → Review/);
    const prompt = c.runtime.wakePrompt(w[0]!);
    expect(prompt).toMatch(/Open → Review/);
    expect(prompt).toMatch(/не работает/);
  });

  it('errors stored for the console are masked and at most about 500 characters', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    c.gh.fail = `gh: token=ghp_${'a'.repeat(36)} ${'x'.repeat(2000)}`;
    await c.tick(min(15));
    const st = c.team.schedules.state(s.id)!;
    expect(st.error!.length).toBeLessThanOrEqual(500);
    expect(st.error).not.toMatch(/ghp_a/);
    const failed = c.events('watch.failed')[0]!;
    expect(failed.summary).not.toMatch(/ghp_a/);
  });

  it('two Slack watchers due in one tick are read in one batch', async () => {
    const c = setup();
    const mk = (ch: string) => c.team.schedules.createWatcher({ agentId: c.lead.id, title: `Канал ${ch}`, text: 'Посмотри канал', everyMinutes: 15, sources: [{ kind: 'slack', channel: ch }] }, T0);
    await mk('C0AAAAAA1'); await mk('C0BBBBBB2');
    const before = c.slack.batches.length;
    await c.tick(min(15));
    expect(c.slack.batches.length).toBe(before + 1);
    expect(c.slack.batches.at(-1)!.map((r) => r.channel).sort()).toEqual(['C0AAAAAA1', 'C0BBBBBB2']);
  });

  it('a failed first read at the owner\'s approval keeps the request waiting and the watcher off', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Внешний', text: 'Ответь внешнему PM', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1' }] }, T0);
    const ask = c.team.gateway.pendingWatch(s.id)!;
    c.slack.failing['C0EXTERN1'] = 'channel_not_found';
    await expect(c.team.gateway.approve(ask.id)).rejects.toThrow(/первая проверка/);
    expect(c.team.gateway.message(ask.id).status).toBe('pending_approval');
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    delete c.slack.failing['C0EXTERN1'];
    await c.team.gateway.approve(ask.id);
    expect(c.team.schedules.get(s.id).enabled).toBe(true);
  });

  it('a tracker scope bigger than one search page does not report issues that only fell off the page as gone', async () => {
    const c = setup();
    for (let i = 100; i < 200; i++) c.tracker.create({ key: `APP-${i}`, project: 'APP', title: `Задача ${i}`, status: 'Open' });
    await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Jira', text: 'Разбери задачи', everyMinutes: 15, sources: [{ kind: 'tracker' }] }, T0);
    // one more issue in the project: nothing was closed, moved or deleted
    c.tracker.create({ key: 'APP-099', project: 'APP', title: 'Новая', status: 'Open' });
    await c.tick(min(15));
    const changes = (c.watches()[0]?.payload.changes as string[] | undefined) ?? [];
    expect(changes.join('\n')).toMatch(/APP-099/);
    expect(changes.join('\n')).not.toMatch(/ушла из выборки/);
  });
});

describe('watchers over HTTP', () => {
  function http() {
    const c = setup();
    const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: r.status, json: await r.json() as any };
    };
    return { ...c, call };
  }

  it('validates sources, takes the baseline on POST, shows watch info without the snapshot, converts back on PATCH', async () => {
    const c = http();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const n = c.team.schedules.list(c.p.id).length;
    expect((await c.call('POST', '/schedules', { agentId: c.lead.id, title: 'GH', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'bad repo' }] })).status).toBe(400);
    expect((await c.call('POST', '/schedules', { agentId: c.lead.id, title: 'GH', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'jira' }] })).status).toBe(400);
    expect(c.team.schedules.list(c.p.id).length).toBe(n);
    const made = await c.call('POST', '/schedules', { agentId: c.lead.id, title: 'GH', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] });
    expect(made.status).toBe(201);
    expect(Object.keys(c.team.schedules.state(made.json.id)!.state)).toEqual(['github:acme/app']);
    const listed = (await c.call('GET', `/schedules?project=${c.p.id}`)).json.schedules.find((s: { id: string }) => s.id === made.json.id);
    expect(listed.watch).toMatchObject({ sources: [{ kind: 'github', repo: 'acme/app' }], error: null });
    expect(JSON.stringify(listed)).not.toContain('"prs"');
    // a source that cannot be read is refused and nothing changes
    c.gh.fail = 'нет доступа';
    const bad = await c.call('PATCH', `/schedules/${made.json.id}`, { sources: [{ kind: 'github', repo: 'acme/other' }] });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(c.team.schedules.get(made.json.id).sources).toEqual([{ kind: 'github', repo: 'acme/app' }]);
    c.gh.fail = null;
    const back = await c.call('PATCH', `/schedules/${made.json.id}`, { sources: null });
    expect(back.status).toBe(200);
    expect(back.json.sources).toBeNull();
    expect(c.team.schedules.state(made.json.id)).toBeUndefined();
  });
});

describe('plain routine converted while its scheduled wake is still queued', () => {
  it('the change is not lost to the dedupe of the old wake', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = c.team.schedules.create({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15 }, T0);
    await c.tick(min(15));   // a plain wake, still queued
    await c.team.schedules.watch(s.id, [{ kind: 'github', repo: 'acme/app' } as WatchSource], OWNER, min(16));
    c.gh.prs[0]!.comments = 1;
    await c.tick(min(30));
    const all = c.db.all<Wakeup>('wakeups', "agent_id = ? AND status = 'queued'", c.lead.id);
    expect(all.some((w) => w.reason === 'watch' && (w.payload.changes as string[]).length === 1)).toBe(true);
  });
});
