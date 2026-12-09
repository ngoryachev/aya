import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createPersona } from '../src/seed.js';

let currentApp: ReturnType<typeof createHttpApp> | null = null; let currentToken = '';
function setup() {
  const c = makeTeam();
  const app = createHttpApp(c.team, c.runtime);
  const token = ensureToken(c.team);
  currentApp = app; currentToken = token;
  const call = async (method: string, path: string, body?: unknown, auth = true) => {
    const r = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() as any };
  };
  return { ...c, app, call, token };
}

describe('http', () => {
  it('lets the owner replace the text of a role and take the built-in one back', async () => {
    const { call } = setup();
    const lead = (await call('GET', '/state')).json.roles.find((r: { name: string }) => r.name === 'techlead');
    expect(lead.customPrompt).toBe(false); expect(lead.promptText).toContain('# Роль: техлид');
    expect((await call('PATCH', `/roles/${lead.id}`, { prompt: 'Ты техлид. Делай по-моему.', memory: 'Сборки запускаешь сам.' })).status).toBe(200);
    let now = (await call('GET', '/state')).json.roles.find((r: { name: string }) => r.name === 'techlead');
    expect(now).toMatchObject({ customPrompt: true, promptText: 'Ты техлид. Делай по-моему.', memory: 'Сборки запускаешь сам.' });
    expect((await call('PATCH', `/roles/${lead.id}`, { resetPrompt: true })).status).toBe(200);
    now = (await call('GET', '/state')).json.roles.find((r: { name: string }) => r.name === 'techlead');
    expect(now.customPrompt).toBe(false); expect(now.promptText).toContain('# Роль: техлид'); expect(now.memory).toBe('Сборки запускаешь сам.');
    expect((await call('PUT', '/memory', { memory: 'Общее правило.' })).status).toBe(200);
    expect((await call('GET', '/state')).json.globalMemory).toBe('Общее правило.');
  });

  it('creates a role of the owner\'s own with outside tool servers, and an isolated project with its bot', async () => {
    const { call, team, runtime } = setup();
    const role = { name: 'assistant', title: 'Помощник', responsibilities: 'Ведёт дела владельца.', prompt: 'Ты помощник владельца.', tools: ['owner_report', 'remind_me', 'memory_append'],
      mcp: [{ name: 'mail', command: 'mail-server', args: ['--stdio'], env: { MAIL_TOKEN: '${MAIL_TOKEN}' }, tools: ['search', 'draft_create'] }] };
    expect((await call('POST', '/roles', { ...role, tools: ['no_such_tool'] })).status).toBe(400);
    expect((await call('POST', '/roles', { ...role, mcp: [{ ...role.mcp[0], name: 'team' }] })).status).toBe(400);
    expect((await call('POST', '/roles', { ...role, mcp: [{ ...role.mcp[0], tools: [] }] })).status).toBe(400);
    expect((await call('POST', '/roles', { ...role, prompt: 'assistant.md' })).status).toBe(400);
    const made = await call('POST', '/roles', role);
    expect(made.status).toBe(201);
    expect((await call('POST', '/roles', role)).status).toBe(400);   // the name is taken
    const p = await call('POST', '/projects', { name: 'Своё', goal: 'Личные дела', executor: 'fake', isolated: true, team: [{ alias: 'Рита', role: 'assistant' }], start: false });
    expect(p.status).toBe(201); expect(p.json.isolated).toBe(true);
    const rita = team.agents(p.json.id)[0]!;
    expect(team.role(rita.roleId)).toMatchObject({ name: 'assistant', mcp: [{ name: 'mail', tools: ['search', 'draft_create'], env: { MAIL_TOKEN: '${MAIL_TOKEN}' } }] });
    const prompt = runtime.systemPrompt(rita, team.role(rita.roleId), team.project(p.json.id));
    expect(prompt).toContain('Ты помощник владельца.'); expect(prompt).toContain('Ведёт дела владельца.');
    // the bot: the token is named, never stored
    expect((await call('PATCH', `/projects/${p.json.id}`, { telegram: { tokenEnv: '123:abc', chatId: '1' } })).status).toBe(400);
    expect((await call('PATCH', `/projects/${p.json.id}`, { telegram: { tokenEnv: 'AYA_OWN_BOT', chatId: '42' } })).json.telegram).toEqual({ tokenEnv: 'AYA_OWN_BOT', chatId: '42' });
    expect((await call('PATCH', `/projects/${p.json.id}`, { telegram: null, isolated: false })).json).toMatchObject({ telegram: null, isolated: false });
    // the role's servers and tools can be changed later
    expect((await call('PATCH', `/roles/${made.json.id}`, { mcp: [], tools: ['owner_report'], title: 'Ассистент' })).json).toMatchObject({ mcp: [], tools: ['owner_report'], title: 'Ассистент' });
  });

  it('refuses requests without the token', async () => {
    const { call } = setup();
    expect((await call('GET', '/state', undefined, false)).status).toBe(401);
    expect((await call('GET', '/health', undefined, false)).status).toBe(200);
  });

  it('drives a decision from the owner side: classify, then change it', async () => {
    const { call, team, runtime, runner } = setup();
    runner.scripts = {};
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false })).json;
    const state = (await call('GET', `/state?project=${p.id}`)).json;
    expect(state.agents.map((a: any) => a.alias)).toEqual(['Майя', 'Тимур', 'Артём', 'Даша', 'Дима', 'Вера']);
    const lead = team.lead(p.id)!;
    const d = team.decisions.propose({ projectId: p.id, agentId: lead.id, title: 'Кэш', context: 'нужен ли', options: [{ key: 'A', label: 'Да' }, { key: 'B', label: 'Нет' }], recommendation: 'A', rationale: '', klass: 'architecture', reversible: true, importance: 'low', confidence: 0.5, proposedPivotal: false, proposedDecider: { kind: 'self' } });
    const bad = await call('POST', `/decisions/${d.id}/classify`, { pivotal: true, decider: { kind: 'owner' }, chosen: 'Z' });
    expect(bad.status).toBe(400);
    const ok = await call('POST', `/decisions/${d.id}/classify`, { pivotal: true, decider: { kind: 'owner' }, chosen: 'B', comment: 'рано' });
    expect(ok.json).toMatchObject({ status: 'resolved', chosen: 'B' });
    expect(ok.json.reinforcement).toMatchObject({ pivotalMatch: false, deciderMatch: false, recommendationMatch: false });
    expect((await call('POST', `/decisions/${d.id}/override`, { chosen: 'A' })).json.chosen).toBe('A');
    await runtime.settle();
    const after = (await call('GET', `/state?project=${p.id}`)).json;
    expect(after.metrics.ownerActions).toBeGreaterThan(0);
    expect(after.autonomy.find((r: any) => r.klass === 'architecture')).toMatchObject({ classified: 1, matched: 0 });
  });

  it('plays the outside world: a tracker issue wakes the PM, a reply reaches the thread', async () => {
    const { call, team, runtime, runner } = setup();
    const seen: string[] = [];
    runner.scripts = { pm: async (w) => { seen.push(w.reason); } };
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false })).json;
    expect((await call('POST', '/sim/tracker', { key: 'demo-1', title: 'x', projectId: p.id })).status).toBe(400);
    expect((await call('POST', '/sim/tracker', { key: 'DEMO-1', title: 'Экспорт', description: 'CSV', projectId: p.id })).status).toBe(201);
    await runtime.settle();
    expect(seen).toEqual(['external_issue']);

    const per = createPersona(team, { name: 'Ира' });
    const pm = team.pm(p.id)!;
    team.gateway.setContact(pm.id, per.id, 'approved');
    const m = await team.gateway.submit({ agentId: pm.id, personaId: per.id, kind: 'question', text: 'Нужен ли экспорт в XLSX?' });
    const sent = (await call('POST', `/messages/${m.id}/approve`, { text: 'Ира, нужен ли экспорт в XLSX?', lesson: { scope: 'all', text: 'Обращайся по имени.' } })).json;
    expect(sent.status).toBe('sent');
    expect((await call('GET', '/state')).json.lessons).toHaveLength(1);
    expect((await call('POST', '/sim/reply', { messageId: m.id, text: 'Нет, CSV хватит' })).status).toBe(200);
    await runtime.settle();
    expect(seen).toEqual(['external_issue', 'message_sent', 'message_reply']);
  });

  it('keeps the assignments of the owner with the answer each got', async () => {
    const { call, team, runtime } = setup();
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake' })).json;
    await runtime.settle();
    const pm = team.pm(p.id)!;
    expect((await call('POST', `/agents/${pm.id}/note`, { text: 'Выясни статус фиксов.' })).status).toBe(200);
    expect((await call('GET', `/state?project=${p.id}`)).json.assignments[0]).toMatchObject({ agentId: pm.id, text: 'Выясни статус фиксов.' });
    await runtime.settle();
    const [a] = (await call('GET', `/state?project=${p.id}`)).json.assignments;
    expect(a).toMatchObject({ status: 'done', text: 'Выясни статус фиксов.' });
    expect(a.answer).toContain('owner_note');   // the fake runner answers with the reasons of its turn
    expect(team.events({ projectId: p.id }).some((e) => e.type === 'assignment.answered')).toBe(true);
    // a pinned assignment is marked, and unpinned again
    expect((await call('POST', `/assignments/${a.id}/pin`, { pinned: true })).status).toBe(200);
    expect((await call('GET', '/assignments')).json.assignments.find((x: any) => x.id === a.id).pinned).toBe(true);
    await call('POST', `/assignments/${a.id}/pin`, { pinned: false });
    expect((await call('GET', '/assignments')).json.assignments.find((x: any) => x.id === a.id).pinned).toBe(false);
    expect((await call('POST', '/assignments/nope/pin', { pinned: true })).status).toBe(404);
  });

  it('lists what waits for the owner in any project with what to decide', async () => {
    const { call, team, runtime } = setup();
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake' })).json;
    await runtime.settle();
    const lead = team.lead(p.id)!;
    const d = team.decisions.propose({ projectId: p.id, agentId: lead.id, title: 'От какой ветки делать фикс', context: 'Есть два пути.', options: [{ key: 'A', label: 'от develop' }, { key: 'B', label: 'от релизной' }], recommendation: 'A', rationale: 'не срочно', klass: 'process', reversible: true, importance: 'low', confidence: 0.8, proposedPivotal: false, proposedDecider: { kind: 'owner' } });
    const [w] = (await call('GET', '/assignments')).json.waiting.filter((x: any) => x.id === d.id);
    expect(w).toMatchObject({ kind: 'decision', project: 'Демо', status: 'candidate', recommendation: 'A', by: lead.alias, proposedDeciderName: 'владелец' });
    expect(w.options.map((o: any) => o.key)).toEqual(['A', 'B']);
    // the owner answers from the dashboard: one call, and nothing waits any more
    expect((await call('POST', `/decisions/${d.id}/classify`, { pivotal: false, decider: { kind: 'owner' }, chosen: 'B' })).json).toMatchObject({ status: 'resolved', chosen: 'B' });
    expect((await call('GET', '/assignments')).json.waiting.some((x: any) => x.id === d.id)).toBe(false);
  });

  it('pauses an agent and holds its work', async () => {
    const { call, team, runtime, runner } = setup();
    let turns = 0; runner.scripts = { pm: async () => { turns++; } };
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false })).json;
    const pm = team.pm(p.id)!;
    await call('PATCH', `/agents/${pm.id}`, { status: 'paused' });
    await call('POST', `/agents/${pm.id}/note`, { text: 'Посмотри приоритеты' });
    await runtime.settle();
    expect(turns).toBe(0);
    await call('PATCH', `/agents/${pm.id}`, { status: 'idle' });
    await runtime.settle();
    expect(turns).toBe(1);
  });

  it('renames a project and keeps everything in it', async () => {
    const { call, team } = setup();
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false })).json;
    const agents = team.agents(p.id).map((a) => a.id);
    const r = await call('PATCH', `/projects/${p.id}`, { name: '  Новое имя ', goal: 'новая цель' });
    expect(r.json.name).toBe('Новое имя');
    expect(r.json.goal).toBe('новая цель');
    expect(team.agents(p.id).map((a) => a.id)).toEqual(agents);
  });

  it('creates a goal, binds a task to it with a pause and shows it in the widget', async () => {
    const { call, team } = setup();
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false })).json;
    expect((await call('POST', '/goals', { projectId: p.id, title: 'Релиз', doneCriterion: 'в проде', dueDate: '31.12' })).status).toBe(400);
    const g = await call('POST', '/goals', { projectId: p.id, title: 'Релиз', doneCriterion: 'в проде', dueDate: '2026-12-31' });
    expect(g.status).toBe(201);
    const t = (await call('POST', '/tasks', { projectId: p.id, title: 'Экран оплаты' })).json;
    const r = await call('PATCH', `/tasks/${t.id}`, { goalId: g.json.id, pausedReason: 'ждём дизайн' });
    expect(r.json).toMatchObject({ goalId: g.json.id, pausedReason: 'ждём дизайн' });
    expect(team.db.all('wakeups', "reason = 'owner_change'").length).toBeGreaterThan(0);
    const w = (await call('GET', `/goals/${g.json.id}/widget`)).json;
    expect(w.tracks[0].items[0]).toMatchObject({ kind: 'task', taskId: t.id, state: 'paused', paused: 'ждём дизайн', href: `#task/${t.id}` });
    expect((await call('GET', `/goals?project=${p.id}`)).json.goals[0]).toMatchObject({ id: g.json.id, counts: { total: 1, accepted: 0 } });
    const child = (await call('POST', '/tasks', { projectId: p.id, title: 'Кнопка оплаты', parentId: t.id })).json;
    const state = (await call('GET', `/state?project=${p.id}`)).json;
    expect(state.goals[0]).toMatchObject({ title: 'Релиз', counts: { total: 2 } });
    expect(state.tasks.find((x: { id: string }) => x.id === child.id)).toMatchObject({ goalId: null, goal: g.json.id });
    expect((await call('PATCH', `/tasks/${t.id}`, { pausedReason: null })).json.pausedReason).toBeNull();
    expect((await call('PATCH', `/goals/${g.json.id}`, { status: 'achieved' })).json.status).toBe('achieved');
  });

  it('compresses answers and files, but never the event stream, whose first frame comes at once', async () => {
    const { app, token, call } = setup();
    await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    const auth = { authorization: `Bearer ${token}` };
    const state = await app.request('/api/state', { headers: { ...auth, 'accept-encoding': 'gzip' } });
    expect(state.headers.get('content-encoding')).toBe('gzip');
    const plain = await app.request('/api/state', { headers: auth });
    expect(plain.headers.get('content-encoding')).toBeNull();
    const js = await app.request('/app.js', { headers: { 'accept-encoding': 'gzip' } });
    expect(js.headers.get('content-encoding')).toBe('gzip');
    const sse = await app.request('/api/events', { headers: { ...auth, 'accept-encoding': 'gzip' } });
    expect(sse.headers.get('content-type')).toContain('text/event-stream');
    expect(sse.headers.get('content-encoding')).toBeNull();
    const reader = sse.body!.getReader();
    const first = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 500))]);
    expect(first).not.toBeNull();
    expect(new TextDecoder().decode(first!.value)).toContain('event: hello');
    await reader.cancel();
  });

  it('sends what changed over the stream, in a batch, after the first frame', async () => {
    const c = makeTeam(); const app = createHttpApp(c.team, c.runtime, { changesMs: 20 }); const token = ensureToken(c.team);
    const sse = await app.request('/api/events', { headers: { authorization: `Bearer ${token}` } });
    const reader = sse.body!.getReader(); let text = '';
    const read = async (until: string) => { const end = Date.now() + 2000; while (!text.includes(until) && Date.now() < end) { const r = await Promise.race([reader.read(), new Promise<null>((res) => setTimeout(() => res(null), 100))]); if (r && !r.done) text += new TextDecoder().decode(r.value); } };
    await read('event: hello');
    const hello = JSON.parse(/event: hello\ndata: (.*)\n/.exec(text)![1]!);
    expect(hello).toEqual({ epoch: c.db.epoch, rev: 0 });
    const p = (await app.request('/api/projects', { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ name: 'Поток', goal: 'цель', executor: 'fake', start: false }) })).json() as any;
    await read('event: changed');
    const batch = JSON.parse(/event: changed\ndata: (.*)\n/.exec(text)![1]!);
    expect(batch.epoch).toBe(c.db.epoch); expect(batch.rev).toBeGreaterThan(0);
    expect(batch.items).toContainEqual({ kind: 'project', id: (await p).id, projectId: (await p).id });
    expect(text).toContain('event: event');   // the log keeps coming as before
    await reader.cancel();
  });

  it('does an action sent twice with one request id once, and answers the second time from memory', async () => {
    const { call, team } = setup();
    const p = (await call('POST', '/projects', { name: 'Демо', goal: 'цель', executor: 'fake', start: false })).json;
    const pm = team.pm(p.id)!; const ira = createPersona(team, { name: 'Ира' }); team.gateway.setContact(pm.id, ira.id, 'approved');
    const m = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Нужен ли экспорт?' });
    const mock = team.gateway.channels.get('mock') as unknown as { sent: unknown[] };
    const before = mock.sent.length;
    const id = { 'x-request-id': 'req-approve-1' };
    // the first one and its retry race: the retry waits for the first and gets its answer
    const [a, b] = await Promise.all([callWith(call, `/messages/${m.id}/approve`, id), callWith(call, `/messages/${m.id}/approve`, id)]);
    expect(a.status).toBe(200); expect(b.status).toBe(200); expect(b.json).toEqual(a.json);
    const later = await callWith(call, `/messages/${m.id}/approve`, id);
    expect(later.status).toBe(200); expect(later.json.status).toBe('sent'); expect(later.headers.get('x-replayed')).toBe('1');
    expect(mock.sent.length - before).toBe(1);
    // another id is another action: this one is refused, the message is already out
    expect((await callWith(call, `/messages/${m.id}/approve`, { 'x-request-id': 'req-approve-2' })).status).toBe(409);
  });

  it('serves the console with ETags and the libraries with a long cache', async () => {
    const { app } = setup();
    const page = await app.request('/');
    expect(page.status).toBe(200);
    const html = await page.text();
    const v = /\/vendor\/preact\.mjs\?v=([^"]+)"/.exec(html)![1]!;
    expect(v).toMatch(/^\d+\.\d+\.\d+-\d+\.\d+\.\d+$/);
    const etag = page.headers.get('etag')!;
    expect(page.headers.get('cache-control')).toBe('no-cache');
    expect((await app.request('/', { headers: { 'if-none-match': etag } })).status).toBe(304);
    for (const f of ['preact.mjs', 'hooks.mjs', 'htm.mjs']) {
      const r = await app.request(`/vendor/${f}?v=${v}`);
      expect(r.status, f).toBe(200);
      expect(r.headers.get('cache-control')).toContain('immutable');
      expect(r.headers.get('content-type')).toContain('javascript');
      expect((await r.text()).length).toBeGreaterThan(500);
    }
    expect((await app.request('/vendor/nope.mjs')).status).toBe(404);
  });
});

async function callWith(call: (m: string, p: string, b?: unknown) => Promise<{ status: number; json: any }>, path: string, headers: Record<string, string>) {
  void call;
  const r = await currentApp!.request(`/api${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${currentToken}`, ...headers }, body: '{}' });
  return { status: r.status, json: await r.json() as any, headers: r.headers };
}
