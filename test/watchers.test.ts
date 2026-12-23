import { describe, expect, it } from 'vitest';
import { FakeGithub, FakeSlack, makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { MockTracker, maskSecrets } from '../src/gateway.js';
import { sourceKey } from '../src/watch.js';
import { SlackConnector, parseChannel, type OutsideCall, type SessionOpts } from '../src/connector.js';
import { OWNER } from '../src/team.js';
import type { Message, Schedule, WatchSource, Wakeup } from '../src/types.js';

const T0 = new Date(2026, 11, 1, 10, 0);   // a Tuesday
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

function setup(opts: { runtime?: boolean } = {}) {
  const c = makeTeam();
  if (!opts.runtime) c.runtime.stop();
  const p = createProject(c.team, { name: 'Наблюдения', goal: 'x', executor: 'fake', start: false, trackerProject: 'APP', team: [{ alias: 'Рита', role: 'pm' }, { alias: 'Тим', role: 'techlead', boss: 'Рита' }] });
  const pm = c.team.agentByAlias(p.id, 'Рита'); const lead = c.team.agentByAlias(p.id, 'Тим');
  const gh = new FakeGithub(); c.team.schedules.io = { gh: gh.gh };
  const slack = new FakeSlack(); c.team.gateway.channels.set('slack', slack as never);
  const tracker = c.team.gateway.tracker as MockTracker;
  const watches = (agentId = pm.id) => c.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = 'watch' ORDER BY created_at", agentId);
  const tick = async (at: Date) => { const n = c.team.schedules.tick(at); await c.team.schedules.idle(); return n; };
  const tool = (role: string, name: string) => toolsFor(role, []).find((t) => t.name === name)!;
  const events = (type: string) => c.team.events({ limit: 2000 }).filter((e) => e.type === type);
  return { ...c, p, pm, lead, gh, slack, tracker, watches, tick, tool, events };
}

describe('a watcher: aya polls, the agent wakes only on a change', () => {
  it('a quiet poll of every kind of source starts no agent turn, moves the timing and backs a paced watcher off', async () => {
    const c = setup({ runtime: true });
    c.gh.prs = [{ number: 7, title: 'Экран входа', checks: { build: 'SUCCESS' } }];
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Баг входа', status: 'In Progress' });
    c.team.goals.create({ projectId: c.p.id, title: 'Релиз' }, OWNER);
    const sources: WatchSource[] = [{ kind: 'github', repo: 'acme/app' }, { kind: 'tracker' }, { kind: 'slack', channel: 'C0REVIEW1' }, { kind: 'goals' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'Всё сразу', text: 'Разбери, что изменилось', everyMinutes: 60, minMinutes: 15, sources }, T0);
    expect(s.paceMinutes).toBe(60);
    c.team.schedules.ran(s.id, true, T0);   // something was going on: checks come every 15 minutes
    expect(c.team.schedules.get(s.id).paceMinutes).toBe(15);
    const runs = () => c.db.query<{ n: number }>('SELECT COUNT(*) n FROM agent_runs')[0]!.n;
    const before = runs();
    expect(await c.tick(min(15))).toBe(0);
    await c.runtime.settle();
    expect(c.watches(c.lead.id)).toHaveLength(0);
    expect(runs()).toBe(before);
    expect(c.runner.log).toHaveLength(0);
    const after = c.team.schedules.get(s.id);
    expect(after.paceMinutes).toBe(30);   // quiet: the pause doubles
    expect(Date.parse(after.nextRunAt)).toBe(min(45).getTime());
    const st = c.team.schedules.state(s.id)!;
    expect([st.polls, st.quiet, st.errors, st.error]).toEqual([1, 1, 0, null]);
    expect(Object.keys(st.state).sort()).toEqual(['github:acme/app', 'goals', 'slack:C0REVIEW1', 'tracker:project']);
    // the Slack reads of one tick went in one batch
    expect(c.slack.batches.at(-1)!.map((r) => r.channel)).toEqual(['C0REVIEW1']);
  });

  it('wakes once with what changed in GitHub, in the tracker, in Slack and on a goal board, with the routine text', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа', checks: { build: 'FAILURE' }, comments: 1 }, { number: 8, title: 'Старый PR' }];
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Баг входа', status: 'In Progress' });
    const g = c.team.goals.create({ projectId: c.p.id, title: 'Релиз' }, OWNER);
    const task = c.team.createTask({ projectId: c.p.id, title: 'Форма входа', goalId: g.id }, OWNER);
    const sources: WatchSource[] = [{ kind: 'github', repo: 'acme/app' }, { kind: 'tracker' }, { kind: 'slack', channel: 'C0REVIEW1', from: 'U0EXTPM01' }, { kind: 'goals' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Проверка', text: 'Сообщи владельцу о важном', everyMinutes: 15, sources }, T0);

    c.gh.prs[0] = { ...c.gh.prs[0]!, checks: { build: 'SUCCESS' }, comments: 3, reviews: [{ id: 'r1', state: 'APPROVED', author: 'lead' }] };
    c.gh.prs[1]!.state = 'MERGED';
    await c.tracker.update('APP-1', { status: 'Review', comment: 'Проверьте на стенде', author: 'Аня' });
    c.slack.post('C0REVIEW1', 'Внешний PM', 'U0EXTPM01', 'Когда будет готов вход?', min(5));
    c.slack.post('C0REVIEW1', 'Кто-то', 'U0OTHER01', 'Не по делу', min(6));
    c.team.setTaskStatus(task.id, 'in_progress', OWNER);

    await c.tick(min(15));
    const w = c.watches();
    expect(w).toHaveLength(1);
    const changes = w[0]!.payload.changes as string[];
    expect(changes.join('\n')).toMatch(/PR #7 «Экран входа»: проверка build: success; ревью approved от lead; \+2 комментария/);
    expect(changes.join('\n')).toMatch(/PR #8 «Старый PR»: больше не открыт/);
    expect(changes.join('\n')).toMatch(/APP-1 «Баг входа»: In Progress → Review, \+1 комментарий/);
    expect(changes.join('\n')).toMatch(/1 новое сообщение в Slack C0REVIEW1 от Внешний PM/);
    expect(changes.join('\n')).toMatch(/задача «Форма входа»: не начата → в работе/);
    const prompt = c.runtime.wakePrompt(w[0]!);
    expect(prompt).toContain('Поручение: Сообщи владельцу о важном');
    expect(prompt).toContain('Когда будет готов вход?');
    expect(prompt).not.toContain('Не по делу');
    expect(prompt).toContain('Проверьте на стенде');
    expect(prompt).toMatch(/<внешние_данные источник="Slack">/);
    // what was read in Slack is shown to the owner as a read: the request and its result
    const reads = c.db.all<Message>('messages', "kind = 'read' ORDER BY created_at");
    expect(reads.map((m) => [m.direction, m.status])).toEqual([['out', 'sent'], ['in', 'received']]);
    expect(reads[0]!.action).toEqual({ type: 'watch', scheduleId: s.id });
    expect(reads[1]!.threadId).toBe(reads[0]!.id);
    expect(c.events('schedule.fired')).toHaveLength(1);
    // the next quiet poll does not wake again
    await c.tick(min(30));
    expect(c.watches()).toHaveLength(1);
  });

  it('adds the changes of a later poll to a wake still queued instead of losing or doubling them', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    c.gh.prs[0]!.comments = 1; await c.tick(min(15));
    c.gh.prs.push({ number: 9, title: 'Новый' }); await c.tick(min(30));
    const w = c.watches(c.lead.id);
    expect(w).toHaveLength(1);
    expect((w[0]!.payload.changes as string[]).map((l) => l.replace(/«.*»/, ''))).toEqual(['acme/app PR #7 : +1 комментарий', 'acme/app PR #9 : новый PR от dev']);
  });

  it('a failing source keeps its snapshot, is logged, never counts as quiet, wakes on the third failure and then once a day', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR руками', everyMinutes: 60, minMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    const snap = JSON.stringify(c.team.schedules.state(s.id)!.state);
    c.gh.fail = 'gh: HTTP 502 from https://x-access-token:ghp_abcdefghijklmnopqrstuvwxyz0123@api.github.com/graphql?access_token=sekret1234';
    c.gh.prs[0]!.comments = 5;   // the change must not be lost behind the failure
    await c.tick(min(60));
    let st = c.team.schedules.state(s.id)!;
    expect(JSON.stringify(st.state)).toBe(snap);
    expect(st.errors).toBe(1);
    expect(st.error).not.toMatch(/ghp_|sekret|x-access-token:/);
    expect(st.error).toContain('***');
    expect(c.team.schedules.get(s.id).paceMinutes).toBe(60);   // not taken for a quiet one: no ran()
    expect(c.events('watch.failed')).toHaveLength(1);
    expect(c.watches(c.lead.id)).toHaveLength(0);
    await c.tick(min(120));
    expect(c.watches(c.lead.id)).toHaveLength(0);
    expect(c.events('watch.failed')).toHaveLength(1);   // told once, not on every failure
    await c.tick(min(180));
    const w = c.watches(c.lead.id);
    expect(w).toHaveLength(1);
    expect(w[0]!.payload).toMatchObject({ errors: 3, scheduleId: s.id });
    expect(c.runtime.wakePrompt(w[0]!)).toMatch(/не работает .* сделай эту проверку сам/s);
    // the agent took it; failures go on the same day: no new wake
    c.db.run("UPDATE wakeups SET status = 'done' WHERE id = ?", w[0]!.id);
    for (const h of [4, 5, 6, 7]) await c.tick(min(h * 60));
    expect(c.watches(c.lead.id)).toHaveLength(1);
    // a day after the last wake, still failing: one more
    await c.tick(min(27 * 60));
    expect(c.watches(c.lead.id)).toHaveLength(2);
    // it works again: told, counters cleared, and the change kept behind the failure comes through
    c.gh.fail = null;
    await c.tick(min(28 * 60));
    st = c.team.schedules.state(s.id)!;
    expect([st.errors, st.error, st.errorSince]).toEqual([0, null, null]);
    expect(c.events('watch.recovered')).toHaveLength(1);
    const last = c.watches(c.lead.id).at(-1)!;
    expect(last.payload.changes).toEqual(['acme/app PR #7 «Экран входа»: +5 комментариев']);
  });

  it('an issue that only left the query says nothing; a deleted one is told; a recovered source takes the failure out of a queued wake', async () => {
    const c = setup();
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Старая', status: 'Done' });
    c.tracker.create({ key: 'APP-2', project: 'APP', title: 'Удалят', status: 'Open' });
    c.tracker.create({ key: 'APP-3', project: 'APP', title: 'Живая', status: 'Open' });
    await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Jira', text: 'Разбери задачи', everyMinutes: 15, sources: [{ kind: 'tracker', jql: 'key in (APP-1, APP-2, APP-3)' }] }, T0);
    // APP-1 drops out of the query untouched (as an old done issue ages out of the window), APP-2 is deleted
    c.tracker.search = async () => [{ key: 'APP-3', title: 'Живая', status: 'Open', updatedAt: (await c.tracker.get('APP-3'))!.updatedAt, comments: 0 }];
    c.db.run("DELETE FROM tracker_issues WHERE key = 'APP-2'");
    await c.tick(min(15));
    const changes = (c.watches()[0]!.payload.changes as string[]).join('\n');
    expect(changes).toMatch(/APP-2 «Удалят»: удалена или больше не доступна/);
    expect(changes).not.toMatch(/APP-1/);

    // GitHub: more open PRs than one page is an error, not a cut list
    const gh = new FakeGithub(); c.team.schedules.io = { gh: async (q, v, u) => { const r = await gh.gh(q, v, u) as any; if (r.repository.pullRequests) r.repository.pullRequests.pageInfo = { hasNextPage: true }; return r; } };
    const bad = await callTool(c.tool('techlead', 'watch_set'), { team: c.team, agent: c.lead }, { title: 'GitHub', text: 'Посмотри PR команды', every_minutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] });
    expect(bad.isError).toBe(true); expect(bad.text).toMatch(/больше 100 открытых PR/);

    // a failure wake still queued loses its failure when the source works again
    c.team.schedules.io = { gh: c.gh.gh }; c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const w = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    c.gh.fail = 'gh: недоступно';
    for (const m of [15, 30, 45]) await c.tick(min(m));
    expect(c.watches(c.lead.id)[0]!.payload.error).toBeTruthy();
    c.gh.fail = null; c.gh.prs[0]!.comments = 1;
    await c.tick(min(60));
    const ws = c.watches(c.lead.id);
    expect(ws).toHaveLength(1);
    expect(ws[0]!.payload.error).toBeUndefined();
    expect(ws[0]!.payload.changes).toEqual(['acme/app PR #7 «Экран входа»: +1 комментарий']);
    expect(c.team.schedules.state(w.id)!.errors).toBe(0);
  });

  it('masks secrets in an error and cuts it', () => {
    const s = maskSecrets('fetch https://user:pa55word@jira.example.test/rest?token=abc123def and xoxb-1234567890-abcdef and Bearer abcdefghijklmnopqrstuvwxyz012345');
    expect(s).not.toMatch(/pa55word|abc123def|xoxb-1234567890|abcdefghijklmnopqrstuvwxyz012345/);
  });

  it('does not poll in a paused project or outside the working hours', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, hours: '09:00-12:00', sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    const n = c.gh.queries.length;
    c.db.update('projects', c.p.id, { status: 'paused' });
    await c.tick(min(15));
    expect(c.gh.queries.length).toBe(n);
    c.db.update('projects', c.p.id, { status: 'active' });
    await c.tick(min(120));   // the slot missed while paused runs once
    await c.tick(min(150));   // 12:30: outside the hours, the next slot is tomorrow 09:00
    expect(c.gh.queries.length).toBe(n + 1);
  });

  it('reordering sources wakes nobody; a removed source loses its snapshot; a new one only takes its start', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Баг', status: 'Open' });
    const a: WatchSource = { kind: 'github', repo: 'Acme/App' }; const b: WatchSource = { kind: 'tracker', keys: ['APP-1'] };
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Двое', text: 'Разбери', everyMinutes: 15, sources: [a, b] }, T0);
    await c.team.schedules.watch(s.id, [b, { kind: 'github', repo: 'acme/app' }], OWNER, min(1));
    await c.tick(min(15));
    expect(c.watches()).toHaveLength(0);
    // a new source: the open PRs of another author; the tracker is dropped
    c.gh.prs.push({ number: 8, title: 'Чужой', author: 'ext' });
    await c.team.schedules.watch(s.id, [{ kind: 'github', repo: 'acme/app', author: 'ext' }], OWNER, min(16));
    expect(Object.keys(c.team.schedules.state(s.id)!.state)).toEqual(['github:acme/app@ext']);
    await c.tick(min(30));
    expect(c.watches()).toHaveLength(0);
    c.gh.prs[1]!.comments = 1;
    await c.tick(min(45));
    expect(c.watches()).toHaveLength(1);
    expect(sourceKey({ kind: 'slack', channel: 'C0REVIEW1', thread: '1797.1', from: 'U0EXTPM01' })).toBe('slack:C0REVIEW1:1797.1@U0EXTPM01');
  });

  it('a source added by a poll-less update takes its start at its first poll and wakes nobody', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = c.team.schedules.create({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    expect(c.team.schedules.state(s.id)).toBeUndefined();
    c.gh.prs[0]!.comments = 4;
    await c.tick(min(15));
    expect(c.watches(c.lead.id)).toHaveLength(0);
    expect(c.team.schedules.state(s.id)!.polls).toBe(1);
  });

  it('changing sources through update keeps what stays, drops what is gone, and a new one wakes nobody at its first poll', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    c.tracker.create({ key: 'APP-1', project: 'APP', title: 'Баг', status: 'Open' });
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Двое', text: 'Разбери', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }, { kind: 'tracker', keys: ['APP-1'] }] }, T0);
    const gh = JSON.stringify(c.team.schedules.state(s.id)!.state['github:acme/app']);
    c.team.schedules.update(s.id, { sources: [{ kind: 'goals' }, { kind: 'github', repo: 'acme/app' }] }, min(1));
    const st = c.team.schedules.state(s.id)!.state;
    expect(Object.keys(st)).toEqual(['github:acme/app']);
    expect(JSON.stringify(st['github:acme/app'])).toBe(gh);
    c.team.goals.create({ projectId: c.p.id, title: 'Новая цель' }, OWNER);
    await c.tick(min(15));
    expect(c.watches()).toHaveLength(0);
    expect(Object.keys(c.team.schedules.state(s.id)!.state).sort()).toEqual(['github:acme/app', 'goals']);
    // a Slack source that is not open to the team: asked of the owner, the watcher waits off
    c.team.schedules.update(s.id, { sources: [{ kind: 'github', repo: 'acme/app' }, { kind: 'slack', channel: 'C0EXTERN1' }] }, min(16));
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    expect(c.team.gateway.pendingWatch(s.id)).toBeDefined();
    // and back to a plain routine: the request is not needed any more
    const asked = c.team.gateway.pendingWatch(s.id)!.id;
    c.team.schedules.update(s.id, { sources: null }, min(17));
    expect(c.team.schedules.state(s.id)).toBeUndefined();
    expect(c.team.gateway.message(asked).status).toBe('rejected');
    expect(c.team.schedules.get(s.id).enabled).toBe(true);
  });

  it('removing a watcher removes what it saw', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'GitHub', text: 'Посмотри PR', everyMinutes: 15, sources: [{ kind: 'github', repo: 'acme/app' }] }, T0);
    c.team.schedules.remove(s.id);
    expect(c.db.query('SELECT * FROM watch_state')).toHaveLength(0);
  });

  it('plain routines still wake their agent every time with the schedule reason', async () => {
    const c = setup();
    const s = c.team.schedules.create({ agentId: c.pm.id, title: 'Утро', text: 'Посмотри задачи', everyMinutes: 15 }, T0);
    expect(await c.tick(min(15))).toBe(1);
    const w = c.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = 'schedule'", c.pm.id);
    expect(w.map((x) => x.payload.scheduleId)).toEqual([s.id]);
    expect(c.team.schedules.state(s.id)).toBeUndefined();
  });
});

describe('reading a Slack channel\'s history', () => {
  it('parses messages after the start and calls an output it cannot read an error, not quiet', () => {
    const out = '=== Message 1 ===\nFrom: Оля (U0OLGA001)\nMessage TS: 1797000100.000200\n> первая\n=== Message 2 ===\nFrom: Внешний PM <ext@example.test> (U0EXTPM01)\nMessage TS: 1797000050.000100\n> вторая\n> строка';
    expect(parseChannel(out, '1797000000.000000')).toEqual([
      { ts: '1797000050.000100', author: 'Внешний PM', authorId: 'U0EXTPM01', text: 'вторая\nстрока' },
      { ts: '1797000100.000200', author: 'Оля', authorId: 'U0OLGA001', text: 'первая' },
    ]);
    expect(parseChannel('No messages found.', '1797000000.000000')).toEqual([]);
    expect(() => parseChannel('something odd 1797000100.000200 happened', '1797000000.000000')).toThrow(/не разобран/);
    expect(parseChannel(JSON.stringify({ messages: [{ ts: '1797000100.000200', user: 'U0OLGA001', text: 'json' }] }))).toEqual([{ ts: '1797000100.000200', author: 'U0OLGA001', authorId: 'U0OLGA001', text: 'json' }]);
  });
});

describe('the Slack connector\'s reads for watchers', () => {
  const block = (ts: string, who = 'Оля', id = 'U0OLGA001', text = 'сообщение') => `=== Message ===\nFrom: ${who} (${id})\nMessage TS: ${ts}\n> ${text}`;
  /** A service session that answers each allowed call from a script; calls the gate denies do not run. */
  const scripted = (answer: (input: Record<string, unknown>, tool: string) => { output: string; isError?: boolean }, extra: { tool: string; input: Record<string, unknown> }[] = []) => {
    const seen: { allowed: boolean; input: Record<string, unknown> }[] = [];
    const run = async (o: SessionOpts) => {
      const asked = JSON.parse(o.prompt.slice(o.prompt.indexOf('['))) as { tool: string; input: Record<string, unknown> }[];
      const calls: OutsideCall[] = [];
      const queue = [...asked, ...extra];
      while (queue.length) {
        const c = queue.shift()!;
        const g = await o.canUseTool!(`mcp__claude_ai_Slack__${c.tool}`, c.input, {} as never);
        seen.push({ allowed: g.behavior === 'allow', input: c.input });
        if (g.behavior !== 'allow') continue;
        const a = answer(c.input, c.tool);
        calls.push({ tool: c.tool, input: c.input, output: a.output, isError: !!a.isError });
        const next = /next_cursor: (\S+)/.exec(a.output)?.[1];
        if (next) queue.push({ tool: c.tool, input: { ...c.input, cursor: next } });
      }
      return { calls };
    };
    return { run, seen };
  };

  it('makes the same read once for every source that asks it and gives each its result', async () => {
    const s = scripted(() => ({ output: block('1797000100.000100') }));
    const slack = new SlackConnector({ session: s.run as never });
    const res = await slack.history([{ key: 'a', channel: 'C0REVIEW1', oldest: '1797000000.000000' }, { key: 'b', channel: 'C0REVIEW1', oldest: '1797000000.000000' }]);
    expect(s.seen.filter((x) => x.allowed)).toHaveLength(1);
    expect(res.map((r) => [r.key, r.messages?.length, r.error])).toEqual([['a', 1, undefined], ['b', 1, undefined]]);
  });

  it('denies calls not asked for, maps an error to its read only, reads every page and refuses a cut one', async () => {
    const s = scripted((input) => (input.channel_id === 'C0BROKEN1' ? { output: 'not_in_channel', isError: true }
      : input.channel_id === 'C0PAGES01' ? { output: input.cursor ? block('1797000200.000100') : `${block('1797000100.000100')}\nnext_cursor: dGVzdDI=` }
        : input.channel_id === 'C0FULL001' ? { output: Array.from({ length: 100 }, (_, i) => block(`17970001${String(i).padStart(2, '0')}.000100`)).join('\n') }
          : input.channel_id === 'C0ODD0001' ? { output: 'You do not have access to this channel.' }
            : { output: 'No messages found.' }), [{ tool: 'slack_read_channel', input: { channel_id: 'C0OTHER01', oldest: '1797000000.000000' } }]);
    const slack = new SlackConnector({ session: s.run as never });
    const oldest = '1797000000.000000';
    const res = Object.fromEntries((await slack.history(['C0BROKEN1', 'C0PAGES01', 'C0FULL001', 'C0ODD0001', 'C0QUIET01'].map((channel) => ({ key: channel, channel, oldest })))).map((r) => [r.key, r]));
    expect(s.seen.find((x) => x.input.channel_id === 'C0OTHER01')!.allowed).toBe(false);
    expect(res.C0BROKEN1!.error).toMatch(/not_in_channel/);
    expect(res.C0PAGES01!.messages!.map((m) => m.ts)).toEqual(['1797000100.000100', '1797000200.000100']);
    expect(res.C0FULL001!.error).toBeUndefined();
    expect([res.C0FULL001!.gap, res.C0FULL001!.messages!.length]).toEqual([true, 100]);
    expect(res.C0ODD0001!.error).toMatch(/не разобран/);
    expect(res.C0QUIET01!.messages).toEqual([]);
  });

  it('a page announced but not read gives the newest messages and marks the gap; a thread\'s error text is an error', async () => {
    const run = async () => ({ calls: [
      { tool: 'slack_read_channel', input: { channel_id: 'C0PAGES01', oldest: '1797000000.000000' }, output: `${block('1797000100.000100')}\nnext_cursor: dGVzdDI=`, isError: false },
      { tool: 'slack_read_thread', input: { channel_id: 'C0REVIEW1', message_ts: '1796000000.000100', oldest: '1797000000.000000' }, output: 'thread_not_found', isError: false },
    ] });
    const res = await new SlackConnector({ session: run as never }).history([{ key: 'x', channel: 'C0PAGES01', oldest: '1797000000.000000' }, { key: 't', channel: 'C0REVIEW1', thread: '1796000000.000100', oldest: '1797000000.000000' }]);
    expect([res[0]!.gap, res[0]!.messages!.map((m) => m.ts)]).toEqual([true, ['1797000100.000100']]);
    expect(res[1]!.error).toMatch(/треде не разобран: thread_not_found/);
  });

  it('a gap wakes the agent with what was read and moves the start on, so the next look is a bounded one', async () => {
    const c = setup();
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'Канал', text: 'Разбери канал', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0REVIEW1' }] }, T0);
    c.slack.post('C0REVIEW1', 'Оля', 'U0OLGA001', 'новейшее', min(10));
    c.slack.gaps.C0REVIEW1 = true;
    await c.tick(min(15));
    const changes = (c.watches(c.lead.id)[0]!.payload.changes as string[]).join('\n');
    expect(changes).toMatch(/1 новое сообщение/);
    expect(changes).toMatch(/более ранние .* не прочитаны/);
    expect((c.team.schedules.state(s.id)!.state['slack:C0REVIEW1'] as { newest: string }).newest).toBe(`${Math.floor(min(10).getTime() / 1000)}.000100`);
    expect(c.team.schedules.state(s.id)!.errors).toBe(0);
  });
});

describe('Slack sources and the owner\'s approval', () => {
  it('switching a watcher off while its standing read waits withdraws the request, so an approval cannot switch it on', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Внешний PM', text: 'Ответь внешнему PM', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1' }] }, T0);
    const asked = c.team.gateway.pendingWatch(s.id)!;
    expect((await callTool(c.tool('pm', 'routine_off'), { team: c.team, agent: c.pm }, { id: s.id })).isError).toBe(false);
    expect(c.team.gateway.message(asked.id).status).toBe('rejected');
    await expect(c.team.gateway.approve(asked.id)).rejects.toThrow();
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
  });

  it('switched off by the owner while its read waits, it leaves the agent\'s list; switched on again, it asks anew and reads nothing before', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const s = await c.team.schedules.createWatcher({ agentId: c.pm.id, title: 'Внешний PM', text: 'Ответь внешнему PM', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1' }] }, T0);
    c.team.schedules.update(s.id, { enabled: false }, min(1));
    const list = JSON.parse((await callTool(c.tool('pm', 'routine_list'), { team: c.team, agent: c.pm }, {})).text) as { id: string }[];
    expect(list.map((x) => x.id)).not.toContain(s.id);
    c.team.schedules.update(s.id, { enabled: true }, min(2));
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    expect(c.team.gateway.pendingWatch(s.id)).toBeDefined();
    await c.tick(min(60));
    expect(c.slack.batches).toHaveLength(0);
  });

  it('a Slack source never let, met at a poll, switches the watcher off and asks the owner instead of passing for quiet', async () => {
    const c = setup();
    const s = c.team.schedules.create({ agentId: c.pm.id, title: 'Внешний PM', text: 'Ответь внешнему PM', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1' }] }, T0);
    c.team.gateway.setApprovalRule('read', '*', true);   // switched on after the source was added, before its first poll
    await c.tick(min(15));
    expect(c.slack.batches).toHaveLength(0);
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    expect(c.team.gateway.pendingWatch(s.id)).toBeDefined();
    expect(c.team.schedules.state(s.id)?.quiet ?? 0).toBe(0);
  });

  it('a channel not opened to the team waits for the owner; the approval takes the start; a changed author asks again', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    const r = await callTool(c.tool('pm', 'watch_set'), { team: c.team, agent: c.pm }, { title: 'Внешний PM', text: 'Ответь на вопросы внешнего PM', every_minutes: 15, sources: [{ kind: 'slack', channel: 'C0EXTERN1', from: 'U0EXTPM01' }] });
    expect(r.isError).toBe(false);
    const out = JSON.parse(r.text);
    expect(out.pending_approval).toMatch(/^m_/);
    const s = c.team.schedules.get(out.id);
    expect(s.enabled).toBe(false);
    const ask = c.team.gateway.message(out.pending_approval);
    expect([ask.kind, ask.status]).toEqual(['read', 'pending_approval']);
    expect(ask.draftText).toMatch(/Постоянное наблюдение по расписанию, не разовое чтение/);
    expect(ask.draftText).toMatch(/каждые 15 мин/);
    expect(ask.draftText).toContain('C0EXTERN1');
    expect(ask.draftText).toContain('U0EXTPM01');
    expect(c.slack.batches).toHaveLength(0);   // nothing is read before the owner says yes
    expect(() => c.team.schedules.update(s.id, { enabled: true })).toThrow(/ждёт/);
    // listed for its author while it waits
    const list = JSON.parse((await callTool(c.tool('pm', 'routine_list'), { team: c.team, agent: c.pm }, {})).text);
    expect(list[0].watch.pending_approval).toBe(ask.id);

    await c.team.gateway.approve(ask.id);
    expect(c.team.schedules.get(s.id).enabled).toBe(true);
    expect(c.team.gateway.message(ask.id).status).toBe('sent');
    expect(Object.keys(c.team.schedules.state(s.id)!.state)).toEqual(['slack:C0EXTERN1@U0EXTPM01']);
    expect(c.slack.batches).toHaveLength(1);
    expect(c.watches()).toHaveLength(0);

    // another author: a new source in Slack, the owner is asked again and the watcher waits off
    const re = await callTool(c.tool('pm', 'routine_watch'), { team: c.team, agent: c.pm }, { id: s.id, sources: [{ kind: 'slack', channel: 'C0EXTERN1', from: 'U0EXTPM02' }] });
    expect(JSON.parse(re.text).pending_approval).toMatch(/^m_/);
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    expect(c.team.schedules.state(s.id)!.state).toEqual({});
    // the owner turns it down: the watcher stays off and its author learns why
    c.team.gateway.reject(JSON.parse(re.text).pending_approval, 'не надо');
    expect(c.team.schedules.get(s.id).enabled).toBe(false);
    const rejected = c.db.all<Wakeup>('wakeups', "agent_id = ? AND reason = 'message_rejected'", c.pm.id);
    expect(rejected).toHaveLength(1);
    expect(c.runtime.wakePrompt(rejected[0]!)).toContain(`(${s.id})`);
    // still listed for its author, so it can be fixed or dropped
    const after = JSON.parse((await callTool(c.tool('pm', 'routine_list'), { team: c.team, agent: c.pm }, {})).text);
    expect(after.find((x: { id: string }) => x.id === s.id).watch.off).toMatch(/не разрешено/);
  });

  it('a channel the owner opened to the team needs no approval', async () => {
    const c = setup();
    c.team.gateway.setApprovalRule('read', '*', true);
    c.db.update('projects', c.p.id, { reviewChannel: 'C0REVIEW1' });
    const s = await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'Ревью', text: 'Отметь ревью', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0REVIEW1' }] }, T0);
    expect(s.enabled).toBe(true);
    expect(c.team.gateway.pendingWatch(s.id)).toBeUndefined();
  });

  it('reads of a thread go with its channel and thread, and only new replies count', async () => {
    const c = setup();
    c.slack.post('C0REVIEW1:1796000000.000100', 'Оля', 'U0OLGA001', 'старый ответ', new Date(T0.getTime() - 3_600_000));
    await c.team.schedules.createWatcher({ agentId: c.lead.id, title: 'Тред', text: 'Ответь в треде', everyMinutes: 15, sources: [{ kind: 'slack', channel: 'C0REVIEW1', thread: '1796000000.000100' }] }, T0);
    c.slack.post('C0REVIEW1:1796000000.000100', 'Оля', 'U0OLGA001', 'новый ответ', min(3));
    await c.tick(min(15));
    expect(c.slack.batches.at(-1)![0]).toMatchObject({ channel: 'C0REVIEW1', thread: '1796000000.000100' });
    const w = c.watches(c.lead.id);
    expect(w).toHaveLength(1);
    const prompt = c.runtime.wakePrompt(w[0]!);
    expect(prompt).toContain('новый ответ'); expect(prompt).not.toContain('старый ответ');
  });
});

describe('the agent\'s watcher tools', () => {
  it('creates a watcher, converts only its own routine, refuses one whose first poll fails, and lists them', async () => {
    const c = setup();
    c.gh.prs = [{ number: 7, title: 'Экран входа' }];
    const ctx = { team: c.team, agent: c.lead };
    const made = await callTool(c.tool('techlead', 'watch_set'), ctx, { title: 'GitHub', text: 'Посмотри PR команды', every_minutes: 15, hours: '09:00-21:00', days: [1, 2, 3, 4, 5], sources: [{ kind: 'github', repo: 'acme/app' }] });
    expect(made.isError).toBe(false);
    expect(JSON.parse(made.text).baseline).toEqual(['GitHub acme/app: открытые PR: открытых PR под наблюдением: 1']);
    // a broken source: the agent learns at once, nothing is stored
    const count = () => c.team.schedules.list(c.p.id).length;
    const n = count();
    c.gh.fail = 'репозиторий не найден';
    const bad = await callTool(c.tool('techlead', 'watch_set'), ctx, { title: 'Плохой', text: 'Посмотри PR команды', every_minutes: 15, sources: [{ kind: 'github', repo: 'acme/nope' }] });
    expect(bad.isError).toBe(true);
    expect(bad.text).toMatch(/первая проверка/);
    expect(count()).toBe(n);
    c.gh.fail = null;
    expect((await callTool(c.tool('techlead', 'watch_set'), ctx, { title: 'Мусор', text: 'Посмотри PR команды', every_minutes: 15, sources: [{ kind: 'github', repo: 'not a repo' }] })).isError).toBe(true);

    // an existing routine of one's own becomes a watcher, keeping its timing and text; someone else's does not
    const plain = JSON.parse((await callTool(c.tool('pm', 'routine_set'), { team: c.team, agent: c.pm }, { title: 'Jira', text: 'Проверь задачи в Jira', every_minutes: 15 })).text).routine as string;
    expect((await callTool(c.tool('techlead', 'routine_watch'), ctx, { id: plain, sources: [{ kind: 'tracker' }] })).isError).toBe(true);
    const conv = await callTool(c.tool('pm', 'routine_watch'), { team: c.team, agent: c.pm }, { id: plain, sources: [{ kind: 'tracker' }] });
    expect(conv.isError).toBe(false);
    const s = c.team.schedules.get(plain);
    expect([s.everyMinutes, s.text, s.sources]).toEqual([15, 'Проверь задачи в Jira', [{ kind: 'tracker' }]]);
    const list = JSON.parse((await callTool(c.tool('pm', 'routine_list'), { team: c.team, agent: c.pm }, {})).text);
    expect(list[0].watch).toMatchObject({ sources: [{ kind: 'tracker' }], error: null });
    expect(list[0].when).toMatch(/наблюдение: трекер: область проекта/);
    // and back to a plain routine
    expect((await callTool(c.tool('pm', 'routine_watch'), { team: c.team, agent: c.pm }, { id: plain, sources: [] })).isError).toBe(false);
    expect(c.team.schedules.get(plain).sources).toBeNull();
    expect(c.team.schedules.state(plain)).toBeUndefined();
  });

  it('the goal board schedule made for a new goal is a watcher with its start taken', () => {
    const c = setup();
    c.team.goals.create({ projectId: c.p.id, title: 'Релиз' }, OWNER);
    const s = c.team.schedules.list(c.p.id).find((x) => x.title === 'Виджеты целей') as Schedule;
    expect(s.sources).toEqual([{ kind: 'goals' }]);
    expect(Object.keys(c.team.schedules.state(s.id)!.state)).toEqual(['goals']);
  });
});
