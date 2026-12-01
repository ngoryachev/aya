import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createPersona } from '../src/seed.js';

function setup() {
  const c = makeTeam();
  const app = createHttpApp(c.team, c.runtime);
  const token = ensureToken(c.team);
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
});
