import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createPersona, createProject } from '../src/seed.js';
import { newId, now } from '../src/db.js';
import { OWNER } from '../src/team.js';
import type { Decision, Message } from '../src/types.js';

function setup() {
  const c = makeTeam();
  const app = createHttpApp(c.team, c.runtime);
  const token = ensureToken(c.team);
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}, auth = true) => {
    const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${token}` } : {}), ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json: any = null; try { json = text ? JSON.parse(text) : null; } catch { json = text; }
    return { status: r.status, json, headers: r.headers };
  };
  return { ...c, app, call, token };
}

/** Two projects with every kind of thing the console shows, decided and undecided. */
async function seeded() {
  const s = setup(); const { team, runtime, runner } = s;
  runner.scripts = {};
  const p = createProject(team, { name: 'Первый', goal: 'цель', executor: 'fake', start: false });
  const q = createProject(team, { name: 'Второй', goal: 'другая цель', executor: 'fake', start: false });
  const pm = team.pm(p.id)!; const lead = team.lead(p.id)!; const qpm = team.pm(q.id)!;
  const ira = createPersona(team, { name: 'Ира' }); const oleg = createPersona(team, { name: 'Олег' });
  const goal = team.goals.create({ projectId: p.id, title: 'Релиз', doneCriterion: 'в проде' }, OWNER);
  const a = team.createTask({ projectId: p.id, title: 'Схема', goalId: goal.id }, OWNER);
  const b = team.createTask({ projectId: p.id, title: 'API', dependsOn: [a.id] }, OWNER);
  team.createTask({ projectId: p.id, title: 'Подзадача API', parentId: b.id }, OWNER);
  team.setTaskStatus(a.id, 'blocked', OWNER, 'ждём доступ');
  team.createTask({ projectId: q.id, title: 'Чужая задача' }, OWNER);
  const propose = (projectId: string, agentId: string, title: string, decider: Decision['proposedDecider'] = { kind: 'owner' }) => team.decisions.propose({ projectId, agentId, title, context: 'контекст', options: [{ key: 'A', label: 'Да' }, { key: 'B', label: 'Нет' }], recommendation: 'A', rationale: '', klass: 'process', reversible: true, importance: 'low', confidence: 0.6, proposedPivotal: false, proposedDecider: decider });
  propose(p.id, lead.id, 'Открытое');
  const r1 = propose(p.id, lead.id, 'Решённое'); team.decisions.classify(r1.id, { pivotal: false, decider: { kind: 'owner' }, chosen: 'B' });
  const c1 = propose(p.id, lead.id, 'Снятое'); team.decisions.cancel(c1.id, OWNER, 'не нужно');
  const aw = propose(p.id, lead.id, 'Ждёт Иру'); team.decisions.classify(aw.id, { pivotal: true, decider: { kind: 'persona', id: ira.id } });
  propose(q.id, qpm.id, 'Чужое решение');
  team.gateway.setContact(pm.id, ira.id, 'approved');
  const pend = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Нужен ли экспорт?' });
  const sent = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Какой формат?' }); await team.gateway.approve(sent.id);
  team.gateway.receive({ replyTo: sent.id, text: 'CSV' });
  await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'question', text: 'Привет, Олег' });   // waits for the contact
  const bad = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'status', text: 'пароль: hunter22secret' });
  team.gateway.reject(pend.id, 'не сейчас');
  const pend2 = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'status', text: 'Статус: всё идёт' });
  team.ownerNote(pm.id, 'Выясни статус'); await runtime.settle();
  team.ownerNote(lead.id, 'Проверь сборку'); await runtime.settle();
  team.reportGap(lead.id, { what: 'Настроить алерты на ошибки', needed: 'доступ к мониторингу' });
  team.db.insert('checkpoints', { id: newId('cp'), projectId: p.id, taskId: b.id, executorRef: 'x1-h0', kind: 'approve_plan', title: 'План', summary: 'готов', payload: { planMd: '1. сделать' }, allowed: ['approve'], status: 'open', decisionId: null, response: null, createdAt: now() });
  return { ...s, p, q, pm, lead, goal, tasks: { a, b }, pend2, bad };
}

describe('console api', () => {
  it('answers every page with its shape, for the project asked, and nothing without the token', async () => {
    const { call, p, q, tasks } = await seeded();
    const pages: [string, string[]][] = [
      [`/meta?project=${p.id}`, ['projects', 'projectId', 'roles', 'personas', 'classes', 'taskStatuses', 'reasonTitles', 'agents']],
      [`/summary?project=${p.id}`, ['projectId', 'attention', 'tasks', 'checkpointsOpen', 'postponed', 'goals', 'agents', 'metrics', 'reports', 'gaps']],
      [`/tasks?project=${p.id}`, ['projectId', 'tasks', 'checkpoints']],
      [`/tasks/${tasks.b.id}`, ['id', 'title', 'dependsOn', 'ready', 'goal', 'checkpoints', 'executorUrl']],
      [`/decisions?project=${p.id}&section=open`, ['projectId', 'section', 'items', 'next', 'total']],
      [`/decisions?project=${p.id}&section=history`, ['projectId', 'section', 'items', 'next', 'total']],
      [`/messages?project=${p.id}&section=pending`, ['projectId', 'section', 'items', 'next', 'total']],
      [`/messages?project=${p.id}&section=contacts`, ['items']],
      [`/messages/stats?project=${p.id}`, ['stats', 'rules']],
      ['/inbox', ['waiting', 'reports', 'gaps', 'atExecutor', 'assignments']],
      ['/assignments/list', ['pinned', 'items', 'next', 'counts', 'projects']],
      [`/agents?project=${p.id}`, ['agents']],
      [`/memory/project?project=${p.id}`, ['memory']], ['/memory/global', ['memory']], ['/lessons', ['lessons']], [`/autonomy?project=${p.id}`, ['stats', 'levels', 'projectLevels']],
      ['/knowledge', ['knowledge', 'learning', 'revertReasons']], [`/world?project=${p.id}`, ['waiting', 'tracker']], [`/packages?project=${p.id}`, ['packages']], [`/schedules?project=${p.id}`, ['schedules']],
    ];
    for (const [path, keys] of pages) {
      const r = await call('GET', path);
      expect(r.status, path).toBe(200);
      for (const k of keys) expect(r.json, `${path} → ${k}`).toHaveProperty(k);
      expect((await call('GET', path, undefined, {}, false)).status, path).toBe(401);
    }
    // the project filter: nothing of the other project comes
    const mine = (await call('GET', `/tasks?project=${p.id}`)).json.tasks; const theirs = (await call('GET', `/tasks?project=${q.id}`)).json.tasks;
    expect(mine.every((t: any) => t.projectId === p.id)).toBe(true); expect(theirs.map((t: any) => t.title)).toEqual(['Чужая задача']);
    expect((await call('GET', `/decisions?project=${q.id}&section=open`)).json.items.map((d: any) => d.title)).toEqual(['Чужое решение']);
    expect((await call('GET', `/inbox?project=${q.id}`)).json.waiting.every((w: any) => w.projectId === q.id)).toBe(true);
    // roles come without their texts: those are read when opened
    const meta = (await call('GET', `/meta?project=${p.id}`)).json;
    expect(meta.roles[0]).not.toHaveProperty('prompt'); expect(meta.roles[0]).not.toHaveProperty('memory'); expect(meta.projects[0]).not.toHaveProperty('memory');
    const role = (await call('GET', `/roles/${meta.roles[0].id}/text`)).json; expect(role.promptText.length).toBeGreaterThan(100);
    expect((await call('GET', '/decisions?section=nope')).status).toBe(400);
  });

  it('gives the same ids, statuses and counters as /api/state', async () => {
    const { call, p } = await seeded();
    const S = (await call('GET', `/state?project=${p.id}`)).json;
    const sum = (await call('GET', `/summary?project=${p.id}`)).json;
    expect(sum.metrics).toEqual(S.metrics);
    expect(sum.goals).toEqual(S.goals);
    // the badges, as the old console counted them from the whole state
    const attn = { decisions: S.decisions.filter((x: any) => x.status === 'candidate' || (x.status === 'awaiting' && x.decider?.kind === 'owner') || (x.needsReview && !x.reviewed && x.status === 'resolved')).length, messages: S.messages.filter((x: any) => x.status === 'pending_approval').length + S.contacts.filter((x: any) => x.status === 'pending').length };
    expect(sum.attention).toEqual(attn);
    expect(sum.checkpointsOpen).toBe(S.checkpoints.filter((c: any) => c.status === 'open' || c.status === 'proposed').length);
    const by: Record<string, number> = {}; for (const t of S.tasks) by[t.status] = (by[t.status] ?? 0) + 1; expect(sum.tasks).toEqual({ total: S.tasks.length, byStatus: by });
    const pick = (x: any) => ({ id: x.id, status: x.status, ready: x.ready, goal: x.goal, dependsOn: x.dependsOn });
    expect((await call('GET', `/tasks?project=${p.id}`)).json.tasks.map(pick)).toEqual(S.tasks.map(pick));
    // the list says whether a task has a description; the text itself comes with the task
    const listed = (await call('GET', `/tasks?project=${p.id}`)).json.tasks;
    expect(listed.every((t: any) => !('description' in t))).toBe(true);
    for (const t of S.tasks) {
      expect(listed.find((x: any) => x.id === t.id).hasDescription).toBe(Boolean(t.description));
      expect((await call('GET', `/tasks/${t.id}`)).json.description).toBe(t.description);
    }
    // decisions: the open ones and every page of the history are the state's, each once
    const all = async (url: string) => { const out: any[] = []; let next: string | null = ''; do { const r: any = (await call('GET', `${url}${next ? `&cursor=${encodeURIComponent(next)}` : ''}`)).json; out.push(...r.items); next = r.next; } while (next); return out; };
    const ds = [...(await all(`/decisions?project=${p.id}&section=open`)), ...(await all(`/decisions?project=${p.id}&section=history&limit=2`))];
    const ds2 = (x: any[]) => x.map((d) => `${d.id}:${d.status}`).sort();
    expect(ds2(ds)).toEqual(ds2(S.decisions));
    expect(ds.find((d) => d.status === 'candidate').precedents).toEqual(S.decisions.find((d: any) => d.status === 'candidate').precedents);
    const ms = [...(await all(`/messages?project=${p.id}&section=pending`)), ...(await all(`/messages?project=${p.id}&section=blocked&limit=1`)), ...(await all(`/messages?project=${p.id}&section=correspondence&limit=2`))];
    expect(ds2(ms)).toEqual(ds2(S.messages));
    expect((await call('GET', `/messages?project=${p.id}&section=contacts`)).json.items.map((x: any) => `${x.agentId}:${x.personaId}`)).toEqual(S.contacts.filter((x: any) => x.status === 'pending').map((x: any) => `${x.agentId}:${x.personaId}`));
    const stats = (await call('GET', `/messages/stats?project=${p.id}`)).json; expect(stats.stats).toEqual(S.messageStats); expect(stats.rules).toEqual(S.approvalRules);
    const ag = (await call('GET', `/agents?project=${p.id}`)).json.agents; const pickA = (a: any) => ({ id: a.id, status: a.status, costUsd: a.costUsd, queued: a.queued, running: a.running });
    expect(ag.map(pickA)).toEqual(S.agents.map(pickA));
    const as = await all(`/assignments/list?project=${p.id}&limit=1`);
    expect(as.map((x: any) => `${x.id}:${x.status}:${x.costUsd}`)).toEqual(S.assignments.map((x: any) => `${x.id}:${x.status}:${x.costUsd}`));
    const one = (await call('GET', `/assignments/${as[0].id}`)).json; expect(one.answer).toBe(S.assignments[0].answer);
    expect((await call('GET', `/packages?project=${p.id}`)).json.packages).toEqual(S.packages);
    const au = (await call('GET', `/autonomy?project=${p.id}`)).json; expect(au.stats).toEqual(S.autonomy); expect(au.levels).toEqual(S.autonomyLevels); expect(au.projectLevels).toEqual(S.projectAutonomy);
    expect((await call('GET', `/world?project=${p.id}`)).json.tracker).toEqual(S.tracker);
    const kn = (await call('GET', '/knowledge')).json; expect(kn.knowledge).toEqual(S.knowledge); expect(kn.learning).toEqual(S.learning);
    expect((await call('GET', '/lessons')).json.lessons).toEqual(S.lessons);
    expect((await call('GET', '/memory/global')).json.memory).toBe(S.globalMemory);
    const meta = (await call('GET', `/meta?project=${p.id}`)).json;
    expect(meta.projects.map((x: any) => x.id)).toEqual(S.projects.map((x: any) => x.id)); expect(meta.projectId).toBe(S.projectId);
    expect(meta.roles.map((r: any) => `${r.id}:${r.customPrompt}:${r.builtin}`)).toEqual(S.roles.map((r: any) => `${r.id}:${r.customPrompt}:${r.builtin}`));
    expect(meta.agents.map((a: any) => a.id)).toEqual(S.agents.map((a: any) => a.id));
    const sch = (await call('GET', `/schedules?project=${p.id}`)).json.schedules; expect(sch.map((x: any) => `${x.id}:${x.when}`)).toEqual(S.schedules.map((x: any) => `${x.id}:${x.when}`));
    // the dashboard of assignments: what waits is what /api/assignments lists
    const exported = (await call('GET', '/assignments')).json; const inbox = (await call('GET', '/inbox')).json;
    expect(inbox.waiting).toEqual(exported.waiting); expect(inbox.reports).toEqual(exported.reports); expect(inbox.gaps).toEqual(exported.gaps); expect(inbox.atExecutor).toEqual(exported.atExecutor);
  });

  it('walks every list by its cursor without gaps or repeats, ties of time included', async () => {
    const { call, team: t } = setup();
    const proj = createProject(t, { name: 'Много', goal: 'цель', executor: 'fake', start: false });
    const pmA = t.pm(proj.id)!; const leadA = t.lead(proj.id)!;
    const ira = createPersona(t, { name: 'Ира' }); t.gateway.setContact(pmA.id, ira.id, 'approved');
    // 75 of each; every third shares its time with the one before
    const at = (i: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, i - (i % 3 === 0 ? 1 : 0))).toISOString();
    for (let i = 0; i < 75; i++) {
      t.db.insert('messages', { id: newId('m'), projectId: proj.id, direction: 'out', channel: 'mock', agentId: pmA.id, personaId: ira.id, kind: 'question', threadId: null, decisionId: null, taskId: null, draftText: `вопрос ${i}`, finalText: `вопрос ${i}`, status: 'sent', edited: false, violations: [], externalId: null, rejectReason: null, action: null, createdAt: at(i), sentAt: at(i) } satisfies Message);
      const d = t.decisions.propose({ projectId: proj.id, agentId: leadA.id, title: `решение ${i}`, context: '', options: [{ key: 'A', label: 'Да' }, { key: 'B', label: 'Нет' }], recommendation: 'A', rationale: '', klass: 'process', reversible: true, importance: 'low', confidence: 0.6, proposedPivotal: false, proposedDecider: { kind: 'owner' } });
      t.decisions.cancel(d.id, OWNER); t.db.update('decisions', d.id, { createdAt: at(i) });
      t.wake(pmA.id, 'owner_note', { text: `поручение ${i}` }); t.db.run("UPDATE wakeups SET created_at = ?, status = 'done' WHERE id = (SELECT id FROM wakeups ORDER BY rowid DESC LIMIT 1)", at(i));
    }
    const walk = async (url: string, key: 'items') => {
      const out: string[] = []; let next: string | null = null; let pages = 0;
      do { const r: any = (await call('GET', `${url}${next ? `&cursor=${encodeURIComponent(next)}` : ''}`)).json; out.push(...r[key].map((x: any) => x.id)); next = r.next; pages++; } while (next);
      return { out, pages };
    };
    for (const url of [`/messages?project=${proj.id}&section=correspondence&limit=30`, `/decisions?project=${proj.id}&section=history&limit=30`, `/assignments/list?project=${proj.id}&limit=30`]) {
      const { out, pages } = await walk(url, 'items');
      expect(pages, url).toBe(3);
      expect(out.length, url).toBe(75);
      expect(new Set(out).size, url).toBe(75);
    }
    // newest first, as the state lists them
    const first = (await call('GET', `/messages?project=${proj.id}&section=correspondence&limit=30`)).json.items;
    expect(first[0].text).toBe('вопрос 74');
    expect((await call('GET', `/messages?project=${proj.id}&section=correspondence&cursor=garbage`)).json.items.length).toBe(30);
  });

  it('answers 304 to a copy that is still current, and a write makes it stale', async () => {
    const { call, p, tasks } = await seeded();
    for (const path of [`/summary?project=${p.id}`, `/tasks?project=${p.id}`, `/decisions?project=${p.id}&section=open`, `/meta?project=${p.id}`]) {
      const first = await call('GET', path); const etag = first.headers.get('etag')!;
      expect(etag, path).toMatch(/^W\/"/);
      const again = await call('GET', path, undefined, { 'if-none-match': etag });
      expect(again.status, path).toBe(304);
    }
    const etag = (await call('GET', `/tasks?project=${p.id}`)).headers.get('etag')!;
    await call('PATCH', `/tasks/${tasks.b.id}`, { priority: 5 });
    const after = await call('GET', `/tasks?project=${p.id}`, undefined, { 'if-none-match': etag });
    expect(after.status).toBe(200); expect(after.headers.get('etag')).not.toBe(etag);
    // a write to a table the page is not built from leaves it as it is
    const lessons = (await call('GET', '/lessons')).headers.get('etag')!;
    await call('PATCH', `/tasks/${tasks.b.id}`, { priority: 6 });
    expect((await call('GET', '/lessons', undefined, { 'if-none-match': lessons })).status).toBe(304);
  });

  it('gives a draft waiting for the owner whole, however long, so that approving it sends it as written', async () => {
    const { call, team, p, pm } = await seeded();
    const ira = team.personas().find((x) => x.name === 'Ира')!;
    const long = `Длинный черновик. ${'слово '.repeat(1000)}`.trim();
    expect(long.length).toBeGreaterThan(5000);
    // the owner may let longer messages out: the policy is his
    team.db.update('projects', p.id, { policy: { denyPatterns: [], maxChars: 20_000, allowCode: false } });
    const m = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: long });
    expect(m.status).toBe('pending_approval');
    // what the approval card reads: the list, and the message by itself when a change names it
    const listed = (await call('GET', `/messages?project=${p.id}&section=pending`)).json.items.find((x: any) => x.id === m.id);
    expect(listed.draftText).toBe(long);
    const one = (await call('GET', `/messages/${m.id}`)).json;
    expect(one.draftText).toBe(long);
    // the card sends back what it shows: the message goes out as written, not as an edit of the owner
    const sent = (await call('POST', `/messages/${m.id}/approve`, { text: one.draftText })).json;
    expect(sent).toMatchObject({ status: 'sent', edited: false });
    expect(sent.finalText).toContain(long);
    expect(team.gateway.lessons()).toHaveLength(0);
  });

  it('tells the approval card which Telegram message a draft answers', async () => {
    const { call, team, p, pm } = await seeded();
    const person = createPersona(team, { name: 'Тестовый Человек', channel: 'telegram', address: '555' });
    team.gateway.setContact(pm.id, person.id, 'approved');
    const m = await team.gateway.submit({ agentId: pm.id, personaId: person.id, kind: 'question', text: 'Да, подходит.', replyToExternal: '1001' });
    expect(m.status).toBe('pending_approval');
    const listed = (await call('GET', `/messages?project=${p.id}&section=pending`)).json.items.find((x: any) => x.id === m.id);
    expect(listed.replyToExternal).toBe('1001');
    expect((await call('GET', `/messages/${m.id}`)).json.replyToExternal).toBe('1001');
    // a draft that answers nothing in Telegram has no such line
    const plain = (await call('GET', `/messages?project=${p.id}&section=pending`)).json.items.find((x: any) => x.id !== m.id);
    expect(plain.replyToExternal ?? null).toBeNull();
  });

  it('shows the beginning of a message in a list and the whole of it on request', async () => {
    const { call, team, p, pm } = await seeded();
    team.gateway.reader = { read: async () => ({ text: 'x'.repeat(9000), calls: [] }) } as any;
    team.gateway.setApprovalRule('read', '*', false);
    const r = await team.gateway.submitRead({ agentId: pm.id, request: 'прочитай канал', reason: 'нужно' });
    const list = (await call('GET', `/messages?project=${p.id}&section=correspondence`)).json.items;
    const res = list.find((m: any) => m.id === r.result!.id);
    expect(res).toMatchObject({ length: 9000, truncated: true, full: `/api/messages/${r.result!.id}/full` });
    expect(res.text.length).toBeLessThanOrEqual(601);
    const one = (await call('GET', `/messages/${r.result!.id}`)).json; expect(one.draftText.length).toBe(4000);
    const full = await call('GET', `/messages/${r.result!.id}/full`); expect(String(full.json).length).toBe(9000);
    const thread = (await call('GET', `/threads/${r.request.id}?project=${p.id}`)).json.messages; expect(thread.map((m: any) => m.id)).toEqual([r.request.id, r.result!.id]);
  });

  it('does not ask the owner to merge a pull request that was closed without merging', async () => {
    const { call, team, p } = await seeded();
    expect(team.project(p.id).mergeBy).toBe('owner');
    const finished = (title: string, executorStatus: 'closed' | 'pr_open', n: number) => { const t = team.createTask({ projectId: p.id, title }, OWNER); team.db.update('tasks', t.id, { status: 'done', executorRef: `x${n}`, executorStatus, prUrl: `https://github.com/example/org/pull/${n}` }); return t; };
    const open = finished('Открытый PR', 'pr_open', 1); const closed = finished('Закрытый PR', 'closed', 2);
    const merges = (await call('GET', `/inbox?project=${p.id}`)).json.waiting.filter((w: any) => w.kind === 'merge').map((w: any) => w.id);
    expect(merges).toContain(open.id);
    expect(merges).not.toContain(closed.id);
  });
});

describe('a decision the owner is not ready to take', () => {
  it('can be put aside and taken back, or withdrawn; the agent hears of each, and it leaves «waiting for you» meanwhile', async () => {
    const { team, call, runtime, runner } = setup();
    runner.scripts = {};
    const p = createProject(team, { name: 'Проект', goal: 'цель', executor: 'fake', start: false });
    const lead = team.lead(p.id)!;
    const propose = (title: string) => team.decisions.propose({ projectId: p.id, agentId: lead.id, title, context: 'контекст', options: [{ key: 'A', label: 'Да' }, { key: 'B', label: 'Нет' }], recommendation: 'A', rationale: '', klass: 'process', reversible: true, importance: 'high', confidence: 0.6, proposedPivotal: true, proposedDecider: { kind: 'owner' } });
    const d = propose('Безопасность'); team.decisions.classify(d.id, { pivotal: true, decider: { kind: 'owner' } });
    const waiting = async () => { const s = (await call('GET', `/summary?project=${p.id}`)).json; return { ...s.attention, postponed: s.postponed }; };
    expect((await waiting()).decisions).toBe(1);

    expect((await call('POST', `/decisions/${d.id}/postpone`)).json.postponedAt).toBeTruthy();
    expect(await waiting()).toMatchObject({ decisions: 0, postponed: 1 });
    // still among the open ones, for the console to show apart, and still holding its task back
    const open = (await call('GET', `/decisions?project=${p.id}&section=open`)).json.items;
    expect(open.find((x: Decision) => x.id === d.id)).toMatchObject({ status: 'awaiting' });
    const wake = (reason: string) => team.db.query<{ n: number }>('SELECT COUNT(*) n FROM wakeups WHERE agent_id = ? AND reason = ?', lead.id, reason)[0]!.n;
    expect(wake('decision_postponed')).toBe(1);
    // putting it aside twice tells the agent once
    await call('POST', `/decisions/${d.id}/postpone`); expect(wake('decision_postponed')).toBe(1);

    await call('POST', `/decisions/${d.id}/resume`);
    expect((await waiting()).decisions).toBe(1);
    // decided after being put aside, it is no longer aside
    await call('POST', `/decisions/${d.id}/postpone`);
    await call('POST', `/decisions/${d.id}/override`, { chosen: 'B' });
    expect(team.decisions.get(d.id)).toMatchObject({ status: 'resolved', postponedAt: null });
    expect((await call('POST', `/decisions/${d.id}/postpone`)).status).toBe(409);

    // withdrawn while waiting for the owner: the agent learns that no decision will come
    const e = propose('Ещё вопрос'); team.decisions.classify(e.id, { pivotal: true, decider: { kind: 'owner' } });
    await call('POST', `/decisions/${e.id}/cancel`, { reason: 'владелец снял вопрос' });
    expect(team.decisions.get(e.id).status).toBe('cancelled');
    expect(wake('decision_cancelled')).toBe(1);
    expect((await waiting()).decisions).toBe(0);
    await runtime.settle();
  });
});
