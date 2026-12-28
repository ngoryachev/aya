import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FakeCompressModel, makeTeam } from './fakes.js';
import { MemoryCompressor } from '../src/memory/compress.js';
import type { PassInput } from '../src/memory/schema.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createPersona, createProject } from '../src/seed.js';
import { newId, now } from '../src/db.js';
import { OWNER } from '../src/team.js';
import { callTool, TOOLS } from '../src/tools.js';
import { Changes, type ChangeItem } from '../src/changes.js';
import { act as tgAct } from '../src/approvals.js';
import { ProjectBots, type BotApi, type BotUpdate } from '../src/bots.js';
import type { Agent } from '../src/types.js';
import { localDay } from '../src/pauses.js';

/** What a case must produce: a kind, and the id and project when they are known in advance. */
type Want = { kind: ChangeItem['kind']; id?: string | null; projectId?: string | null };
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/** A team with one project in every state the actions need, the runtime held so that only the action itself writes. */
async function fixture() {
  const c = makeTeam(); const { team, db } = c;
  c.runtime.stop();
  const changes = new Changes(team, 5);
  const app = createHttpApp(team, c.runtime, { changesMs: 5 }); const token = ensureToken(team);
  const p = createProject(team, { name: 'Таблица', goal: 'цель', executor: 'fake', start: false, repoPath: process.cwd() });
  db.update('projects', p.id, { mergeBy: 'techlead', acceptance: 'executor', reviewChannel: 'C0REVIEW01', ghUser: 'owner-gh', announceSince: '2020-01-01T00:00:00.000Z', reviewers: 'U0REVIEW01', writeChannels: 'C0PODCHAN1' });
  const by = (alias: string) => team.agents(p.id).find((a) => a.alias === alias)!;
  const pm = by('Майя'); const lead = by('Тимур'); const dasha = by('Даша'); const dima = by('Дима'); const vera = by('Вера');
  const ira = createPersona(team, { name: 'Ира', channel: 'mock' }); const oleg = createPersona(team, { name: 'Олег' });
  team.gateway.setContact(pm.id, ira.id, 'approved'); team.gateway.setContact(dasha.id, ira.id, 'approved');
  (team.gateway.tracker as any).create({ key: 'DEMO-1', project: 'DEMO', title: 'Из трекера' });
  team.gateway.reader = { read: async () => ({ text: 'прочитано', calls: [] }) } as any;
  team.gateway.channels.set('slack', {
    name: 'slack', send: async (m) => ({ externalId: '500.000002', threadId: m.threadId ?? `${m.to}:500.000002` }),
    replies: async ([t]) => [{ threadId: t!.threadId, ts: t!.threadId.split(':')[1]!, author: 'Оля', text: 'объявлен https://github.com/acme/app/pull/9' }],
    react: async () => {}, mentions: async () => false,
  });
  team.gateway.pullOf = async () => ({ author: 'owner-gh', open: true, draft: false, createdAt: '2026-01-01T00:00:00Z', title: 'PR' });
  team.gateway.reviewOf = async () => ({ state: 'approved', url: 'https://github.com/acme/app/pull/9#pullrequestreview-1', comments: 0, open: true });
  team.knowledge.think = async () => '[]';
  const call = async (method: string, url: string, body?: unknown) => {
    const r = await app.request(`/api${url}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) as any };
  };
  /** Runs `fn` and returns what the console is told about it. */
  const watch = async (fn: () => Promise<unknown> | unknown) => {
    changes.flush(); const seen: ChangeItem[] = []; const off = changes.on((b) => seen.push(...b.items));
    let error: unknown = null; let result: unknown;
    try { result = await fn(); } catch (e) { error = e; }
    await new Promise((r) => setTimeout(r, 0)); changes.flush(); off();
    return { seen, error, result };
  };
  return { ...c, changes, app, call, watch, p, pm, lead, dasha, dima, vera, ira, oleg };
}

const has = (seen: ChangeItem[], w: Want) => seen.some((s) => s.kind === w.kind && (w.id === undefined || s.id === w.id) && (w.projectId === undefined || s.projectId === w.projectId));
const show = (seen: ChangeItem[]) => seen.map((s) => `${s.kind}:${s.id}:${s.projectId}`).join(', ');

describe('changed', () => {
  it('every mutating route of the console tells the console what changed', async () => {
    const f = await fixture(); const { team, db, call, watch, p, pm, lead, dasha, ira, oleg } = f;
    const P = p.id;
    // what the routes act on
    const task = team.createTask({ projectId: P, title: 'Задача' }, OWNER);
    const goal = team.goals.create({ projectId: P, title: 'Цель' }, OWNER);
    const propose = (title: string) => team.decisions.propose({ projectId: P, agentId: lead.id, title, context: '', options: [{ key: 'A', label: 'Да' }, { key: 'B', label: 'Нет' }], recommendation: 'A', rationale: '', klass: 'process', reversible: true, importance: 'low', confidence: 0.5, proposedPivotal: false, proposedDecider: { kind: 'owner' } });
    const dClassify = propose('классифицировать'); const dOverride = propose('изменить'); const dReview = propose('проверить'); const dCancel = propose('снять'); const dLater = propose('отложить');
    team.decisions.classify(dOverride.id, { pivotal: false, decider: { kind: 'owner' }, chosen: 'A' }); team.decisions.classify(dReview.id, { pivotal: false, decider: { kind: 'owner' }, chosen: 'A' });
    db.update('decisions', dReview.id, { needsReview: true, reviewed: false });
    const mApprove = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Вопрос раз' });
    const mReject = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Вопрос два' });
    const mSent = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Вопрос три' }); await team.gateway.approve(mSent.id);
    await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'question', text: 'Олегу' });   // a pending contact
    const report = team.emit({ type: 'agent.report', projectId: P, actor: { kind: 'agent', id: pm.id }, summary: 'важно', payload: { text: 'важно' } });
    const proposal = team.proposePerson(pm.id, { name: 'Новый Человек', address: '', title: '', expertise: '', why: 'нужен проекту', source: 'тред' }).proposal!;
    const gap = team.reportGap(dasha.id, { what: 'Сделать алерты', needed: 'доступ' }).gap;
    const kn = { id: newId('k'), scope: 'all', roleId: null, text: 'правило', basis: '', projectId: null, source: 'learned', status: 'active', revertReason: null, createdAt: now(), revertedAt: null };
    db.insert('knowledge', kn);
    const lesson = team.gateway.addLesson({ scope: 'all', text: 'коротко' });
    const schedule = team.schedules.create({ agentId: pm.id, title: 'Утро', text: 'посмотри задачи', at: '09:00' });
    team.ownerNote(pm.id, 'Поручение');
    const assignment = db.one<{ id: string }>('wakeups', "reason = 'owner_note'")!;
    f.executor.plan = [];
    const landing = team.createTask({ projectId: P, title: 'Готовая', assigneeId: dasha.id }, OWNER);
    db.update('tasks', landing.id, { intake: { ready: true, gaps: [] } });
    await team.exec.start(landing.id, dasha.id, 'сделай'); await team.exec.sync(); team.setTaskStatus(landing.id, 'done', OWNER);
    const role = db.one<{ id: string }>('roles', "name = 'pm'")!;
    // the guard's table: a host of each list to remove, and a log row to mark
    const prodHost = team.guardHosts.setProdHost({ projectId: P, host: '198.51.100.7', folders: ['/srv/demo'], services: ['demo-api'] });
    const listedHost = team.guardHosts.addListed({ host: 'status.example.com', projectId: P });
    db.insert('guard_checks', { id: 'gc_mark', at: now(), toolUseId: null, command: 'git push origin feat', class: 'repo.write', parts: [], source: 'parser', decision: 'shadow', mode: 'current', agentId: dasha.id, role: 'developer', projectId: P, taskId: null, why: null, parserVersion: 'x', classesVersion: 1, level: 2, sample: false });
    // a stopped command of the guard: a card on that row, and a model for its "Explain"
    const card = team.guardCards.open({ agentId: dasha.id, role: 'developer', projectId: P, taskId: null, mode: 'table', klass: 'repo.write', call: { kind: 'shell', command: 'git push origin feat' }, hash: 'h_demo' }, { why: 'уровень 1', guardRowId: 'gc_mark' });
    team.guardCards.explainer = { model: 'stub-model', explain: async () => 'Отправляет ветку feat на удалённый репозиторий.' };

    // compressed memory: an agent's section live after two passes, with a change, a dispute and a rule conflict (invented)
    const memModel = new FakeCompressModel(); team.memory.compressor = new MemoryCompressor(team, memModel);
    const memNone = { rules_new: [], changes: [], merges: [], disputes: [], answers_applied: [], rule_conflicts: [] };
    team.appendMemory('agent', dasha.id, 'Владелец: релизы по средам.', OWNER); team.appendMemory('agent', dasha.id, 'Выкладка по пятницам.', OWNER);
    memModel.answers.push((input: PassInput) => ({ output: { ...memNone, topics: [{ slug: 'deploy', title: 'Выкладка', summary: 's', place: 'body', text: 'Выкладка по пятницам.' }], consumed: input.tail.map((e) => ({ hash: e.hash, to: e.text.includes('Владелец') ? 'rule' : 'deploy' })), rules_new: [{ text: 'Релизы по средам.', source_hash: input.tail.find((e) => e.text.includes('Владелец'))!.hash }] } }));
    await team.memory.compressor.run('agent', dasha.id, { trigger: 'now' }); await team.memory.review('agent', dasha.id);
    const memRule = team.memory.rules('agent', dasha.id, ['approved'])[0]!; const memFirst = team.memory.live('agent', dasha.id)!;
    team.appendMemory('agent', dasha.id, 'Выкладка по вторникам.', OWNER); team.appendMemory('agent', dasha.id, 'Владелец: релизы по четвергам.', OWNER);
    memModel.answers.push((input: PassInput) => ({ output: { ...memNone, topics: [{ slug: 'deploy', text: 'Выкладка по вторникам.' }], consumed: input.tail.map((e) => ({ hash: e.hash, to: 'deploy' })),
      changes: [{ kind: 'removed', topic: 'deploy', before: 'по пятницам', after: 'по вторникам', reason: 'сменилось', source_ref: `entry:${input.tail[0]!.hash}` }],
      disputes: [{ topic: 'deploy', question: 'Кто выкладывает?', a: { text: 'Вера.', source_ref: 'topic:deploy' }, b: { text: 'Олег.', source_ref: `entry:${input.tail[0]!.hash}` } }],
      rule_conflicts: [{ rule_id: memRule.id, new_text: 'Релизы по четвергам.', source_ref: `entry:${input.tail[1]!.hash}`, reason: 'новое указание' }] } }));
    await team.memory.compressor.run('agent', dasha.id, { trigger: 'now' });
    const memChange = team.memory.changes('agent', dasha.id).find((x) => x.kind === 'removed')!;
    const memConflict = team.memory.rules('agent', dasha.id, ['proposed']).find((r) => r.replaces)!;
    const memWant = [{ kind: 'meta' as const, id: 'memory', projectId: P }];
    // the owner's pauses: one to lift, one to extend (invented)
    const pzLift = team.createTask({ projectId: P, title: 'Снять паузу' }, OWNER); team.setPause(pzLift.id, 'подождать', OWNER);
    const pzExtend = team.createTask({ projectId: P, title: 'Продлить паузу' }, OWNER); team.setPause(pzExtend.id, 'подождать', OWNER);
    const pauseOf = (taskId: string) => team.pauses.forTask(team.task(taskId))!;
    const later = localDay(new Date(Date.now() + 20 * 86_400_000));

    const cases: { route: string; run: () => Promise<{ status: number }>; want: Want[] | 'none'; note?: string }[] = [
      { route: 'POST /api/assignments/:id/pin', run: () => call('POST', `/assignments/${assignment.id}/pin`, { pinned: true }), want: [{ kind: 'assignment', id: null }] },
      { route: 'POST /api/projects', run: () => call('POST', '/projects', { name: 'Ещё', goal: 'цель', executor: 'fake', start: false }), want: [{ kind: 'project' }, { kind: 'agent' }] },
      { route: 'PATCH /api/projects/:id', run: () => call('PATCH', `/projects/${P}`, { memory: 'память', status: 'paused' }), want: [{ kind: 'project', id: P, projectId: P }] },
      { route: 'POST /api/projects/:id/branches/close', run: () => call('POST', `/projects/${P}/branches/close`, { repo: 'app', branch: 'feature/v3' }), want: [{ kind: 'project', id: P, projectId: P }] },
      { route: 'POST /api/personas', run: () => call('POST', '/personas', { name: 'Аня' }), want: [{ kind: 'meta', projectId: null }] },
      { route: 'PATCH /api/personas/:id', run: () => call('PATCH', `/personas/${ira.id}`, { title: 'аналитик' }), want: [{ kind: 'meta', id: ira.id }] },
      { route: 'PATCH /api/agents/:id', run: () => call('PATCH', `/agents/${dasha.id}`, { alias: 'Дарья' }), want: [{ kind: 'agent', id: dasha.id, projectId: P }] },
      { route: 'POST /api/agents', run: () => call('POST', '/agents', { projectId: P, alias: 'Новенький', role: 'developer' }), want: [{ kind: 'agent', projectId: P }] },
      { route: 'POST /api/agents/:id/interrupt', run: () => call('POST', `/agents/${pm.id}/interrupt`, {}), want: 'none', note: 'only an event; the end of the interrupted turn writes the agent' },
      { route: 'POST /api/agents/:id/assistant', run: () => call('POST', `/agents/${pm.id}/assistant`, { text: 'вызови executor_review с номером PR' }), want: [{ kind: 'agent', id: pm.id, projectId: P }] },
      { route: 'POST /api/agents/:id/note', run: () => call('POST', `/agents/${pm.id}/note`, { text: 'ещё поручение' }), want: [{ kind: 'assignment', projectId: P }, { kind: 'agent', id: pm.id, projectId: P }] },
      { route: 'PATCH /api/agents/:id/memory', run: () => call('PATCH', `/agents/${pm.id}/memory`, { memory: 'm' }), want: [{ kind: 'agent', id: pm.id, projectId: P }] },
      { route: 'PUT /api/secrets/:name', run: () => call('PUT', '/secrets/X_KEY', { value: 'v' }), want: 'none', note: 'keys live in a file, not in the database' },
      { route: 'DELETE /api/secrets/:name', run: () => call('DELETE', '/secrets/X_KEY'), want: 'none', note: 'keys live in a file, not in the database' },
      { route: 'POST /api/knowledge/learn', run: () => call('POST', '/knowledge/learn', {}), want: [{ kind: 'meta', id: 'learn.last_result' }] },
      { route: 'POST /api/knowledge/:id/revert', run: () => call('POST', `/knowledge/${kn.id}/revert`, { reason: 'misread' }), want: [{ kind: 'meta', id: kn.id }] },
      { route: 'PATCH /api/knowledge/:id', run: () => call('PATCH', `/knowledge/${kn.id}`, { text: 'Пиши людям коротко и по делу.' }), want: [{ kind: 'meta', id: kn.id }] },
      { route: 'POST /api/knowledge/:id/restore', run: () => call('POST', `/knowledge/${kn.id}/restore`, {}), want: [{ kind: 'meta', id: kn.id }] },
      { route: 'POST /api/setup/import', run: () => call('POST', '/setup/import', { format: 'aya-setup', version: 1, globalMemory: 'из файла' }), want: [{ kind: 'meta', id: 'memory' }] },
      { route: 'POST /api/gaps/:id/close', run: () => call('POST', `/gaps/${gap.id}/close`, { note: 'дали доступ' }), want: [{ kind: 'meta', id: gap.id, projectId: P }, { kind: 'agent', id: dasha.id }] },
      { route: 'PUT /api/memory', run: () => call('PUT', '/memory', { memory: 'общее' }), want: [{ kind: 'meta', id: 'memory' }] },
      { route: 'POST /api/roles', run: () => call('POST', '/roles', { name: 'helper', title: 'Помощник', prompt: 'ты помощник' }), want: [{ kind: 'meta' }] },
      { route: 'PATCH /api/roles/:id', run: () => call('PATCH', `/roles/${role.id}`, { memory: 'роль' }), want: [{ kind: 'meta', id: role.id }] },
      { route: 'POST /api/tasks', run: () => call('POST', '/tasks', { projectId: P, title: 'Новая' }), want: [{ kind: 'task', projectId: P }] },
      { route: 'PATCH /api/tasks/:id', run: () => call('PATCH', `/tasks/${task.id}`, { priority: 3, goalId: goal.id }), want: [{ kind: 'task', id: task.id, projectId: P }] },
      { route: 'POST /api/goals', run: () => call('POST', '/goals', { projectId: P, title: 'Вторая цель' }), want: [{ kind: 'goal', projectId: P }] },
      { route: 'PATCH /api/goals/:id', run: () => call('PATCH', `/goals/${goal.id}`, { title: 'Переименована' }), want: [{ kind: 'goal', id: goal.id, projectId: P }] },
      { route: 'POST /api/tasks/:id/land', run: () => call('POST', `/tasks/${landing.id}/land`, {}), want: [{ kind: 'task', id: landing.id, projectId: P }] },
      { route: 'POST /api/decisions/:id/classify', run: () => call('POST', `/decisions/${dClassify.id}/classify`, { pivotal: false, decider: { kind: 'owner' }, chosen: 'B' }), want: [{ kind: 'decision', id: dClassify.id, projectId: P }] },
      { route: 'POST /api/decisions/:id/override', run: () => call('POST', `/decisions/${dOverride.id}/override`, { chosen: 'B' }), want: [{ kind: 'decision', id: dOverride.id, projectId: P }] },
      { route: 'POST /api/decisions/:id/review', run: () => call('POST', `/decisions/${dReview.id}/review`, { ok: true }), want: [{ kind: 'decision', id: dReview.id, projectId: P }] },
      { route: 'POST /api/decisions/:id/postpone', run: () => call('POST', `/decisions/${dLater.id}/postpone`), want: [{ kind: 'decision', id: dLater.id, projectId: P }] },
      { route: 'POST /api/decisions/:id/resume', run: () => call('POST', `/decisions/${dLater.id}/resume`), want: [{ kind: 'decision', id: dLater.id, projectId: P }] },
      { route: 'POST /api/decisions/:id/cancel', run: () => call('POST', `/decisions/${dCancel.id}/cancel`, {}), want: [{ kind: 'decision', id: dCancel.id, projectId: P }] },
      { route: 'POST /api/autonomy', run: () => call('POST', '/autonomy', { roleId: role.id, klass: 'process', level: 2, projectId: P }), want: [{ kind: 'meta', id: 'autonomy', projectId: P }] },
      { route: 'POST /api/guard/levels', run: () => call('POST', '/guard/levels', { klass: 'repo.write', role: 'developer', level: 3, projectId: P }), want: [{ kind: 'meta', id: 'guard-table', projectId: P }] },
      { route: 'POST /api/guard/allow-always', run: () => call('POST', '/guard/allow-always', { klass: 'repo.read', on: true }), want: [{ kind: 'meta', id: 'guard-table' }] },
      { route: 'POST /api/guard/prod-hosts', run: () => call('POST', '/guard/prod-hosts', { projectId: P, host: '203.0.113.10', folders: ['/srv/orders'], services: ['orders-api'] }), want: [{ kind: 'meta', id: 'guard-table', projectId: P }] },
      { route: 'DELETE /api/guard/prod-hosts/:id', run: () => call('DELETE', `/guard/prod-hosts/${prodHost.id}`), want: [{ kind: 'meta', id: 'guard-table' }] },
      { route: 'POST /api/guard/listed-hosts', run: () => call('POST', '/guard/listed-hosts', { host: 'docs.example.org', projectId: null }), want: [{ kind: 'meta', id: 'guard-table' }] },
      { route: 'DELETE /api/guard/listed-hosts/:id', run: () => call('DELETE', `/guard/listed-hosts/${listedHost.id}`), want: [{ kind: 'meta', id: 'guard-table' }] },
      { route: 'POST /api/guard/cards/:id/explain', run: () => call('POST', `/guard/cards/${card.id}/explain`, {}), want: [{ kind: 'meta', id: 'guard-cards', projectId: P }] },
      { route: 'POST /api/guard/cards/:id/press', run: () => call('POST', `/guard/cards/${card.id}/press`, { action: 'once' }), want: [{ kind: 'meta', id: 'guard-cards', projectId: P }, { kind: 'agent', id: dasha.id }] },
      { route: 'POST /api/guard/digest', run: () => call('POST', '/guard/digest', { at: '18:30' }), want: 'none', note: 'a setting of the guard: the class table page reads it with its ETag' },
      { route: 'POST /api/guard/checks/:id/reviewed', run: () => call('POST', '/guard/checks/gc_mark/reviewed', { reviewed: true }), want: [{ kind: 'meta', id: 'guard', projectId: P }] },
      { route: 'POST /api/messages/:id/approve', run: () => call('POST', `/messages/${mApprove.id}/approve`, {}), want: [{ kind: 'message', id: mApprove.id, projectId: P }] },
      { route: 'POST /api/messages/:id/reject', run: () => call('POST', `/messages/${mReject.id}/reject`, { reason: 'нет' }), want: [{ kind: 'message', id: mReject.id, projectId: P }] },
      { route: 'POST /api/reports/:id/settle', run: () => call('POST', `/reports/${report.id}/settle`, {}), want: [{ kind: 'meta', projectId: P }] },
      { route: 'POST /api/people/:id/decide', run: () => call('POST', `/people/${proposal.id}/decide`, { approve: true }), want: [{ kind: 'meta', id: proposal.id, projectId: P }] },
      { route: 'POST /api/contacts', run: () => call('POST', '/contacts', { agentId: pm.id, personaId: oleg.id, status: 'approved' }), want: [{ kind: 'message', id: `contact:${pm.id}:${oleg.id}`, projectId: P }] },
      { route: 'POST /api/lessons', run: () => call('POST', '/lessons', { scope: 'all', text: 'без воды' }), want: [{ kind: 'meta' }] },
      { route: 'PATCH /api/lessons/:id', run: () => call('PATCH', `/lessons/${lesson.id}`, { active: false }), want: [{ kind: 'meta', id: lesson.id }] },
      { route: 'POST /api/approval-rules', run: () => call('POST', '/approval-rules', { kind: 'status', requireApproval: false }), want: [{ kind: 'message', id: null }] },
      { route: 'POST /api/schedules', run: () => call('POST', '/schedules', { agentId: pm.id, title: 'Вечер', text: 'итоги дня', at: '19:00' }), want: [{ kind: 'meta', projectId: P }] },
      { route: 'PATCH /api/schedules/:id', run: () => call('PATCH', `/schedules/${schedule.id}`, { enabled: false }), want: [{ kind: 'meta', id: schedule.id, projectId: P }] },
      { route: 'DELETE /api/schedules/:id', run: () => call('DELETE', `/schedules/${schedule.id}`), want: [{ kind: 'meta', id: schedule.id }] },
      { route: 'POST /api/pauses', run: () => call('POST', '/pauses', { projectId: P, trackerKey: 'demo-5', reason: 'ждём ответа заказчика', reviewOn: later }), want: [{ kind: 'meta', id: 'pauses', projectId: P }] },
      { route: 'POST /api/pauses/review-at', run: () => call('POST', '/pauses/review-at', { at: '09:30' }), want: [{ kind: 'meta', id: 'pause.review_at' }] },
      { route: 'POST /api/pauses/:id/lift', run: () => call('POST', `/pauses/${pauseOf(pzLift.id).id}/lift`, {}), want: [{ kind: 'meta', id: 'pauses', projectId: P }, { kind: 'task', id: pzLift.id, projectId: P }] },
      { route: 'POST /api/pauses/:id/extend', run: () => call('POST', `/pauses/${pauseOf(pzExtend.id).id}/extend`, { reviewOn: later }), want: [{ kind: 'meta', id: 'pauses', projectId: P }, { kind: 'task', id: pzExtend.id, projectId: P }] },
      { route: 'POST /api/sync', run: () => call('POST', '/sync', {}), want: 'none', note: 'nothing at the executor changed' },
      { route: 'PUT /api/memory/settings', run: () => call('PUT', '/memory/settings', { maxUsdDay: 40 }), want: [{ kind: 'meta', id: 'memory.max_usd_day', projectId: null }] },
      { route: 'POST /api/memory/:scope/:id/compress', run: () => { db.quiet(() => db.run("UPDATE agents SET status = 'idle'")); memModel.answers.push((input: PassInput) => ({ output: { ...memNone, topics: [{ slug: 'notes', title: 'Заметки', summary: 's', place: 'body', text: 'Заметки.' }], consumed: input.tail.map((e) => ({ hash: e.hash, to: 'notes' })) } })); return call('POST', `/memory/project/${P}/compress`, {}); }, want: memWant },
      { route: 'POST /api/memory/:scope/:id/rules', run: () => call('POST', `/memory/project/${P}/rules`, { text: 'Своё правило.' }), want: memWant },
      { route: 'POST /api/memory/:scope/:id/rules/review', run: () => call('POST', `/memory/project/${P}/rules/review`, {}), want: memWant },
      { route: 'PATCH /api/memory-rules/:id', run: () => call('PATCH', `/memory-rules/${memRule.id}`, { text: 'Релизы только по средам.' }), want: memWant },
      { route: 'POST /api/memory-rules/:id/conflict', run: () => call('POST', `/memory-rules/${memConflict.id}/conflict`, { accept: false }), want: memWant },
      { route: 'POST /api/memory/:scope/:id/topics/:slug/pin', run: () => call('POST', `/memory/agent/${dasha.id}/topics/deploy/pin`, { pin: 'index' }), want: memWant },
      { route: 'POST /api/memory/:scope/:id/disputes/:slug/answer', run: () => call('POST', `/memory/agent/${dasha.id}/disputes/deploy/answer`, { choice: 'a' }), want: memWant },
      { route: 'POST /api/memory-changes/:id/restore', run: () => call('POST', `/memory-changes/${memChange.id}/restore`, {}), want: memWant },
      { route: 'POST /api/memory/:scope/:id/versions/:vid/restore', run: () => call('POST', `/memory/agent/${dasha.id}/versions/${memFirst.id}/restore`, {}), want: memWant },
      { route: 'POST /api/sim/reply', run: () => call('POST', '/sim/reply', { messageId: mSent.id, text: 'Ответ' }), want: [{ kind: 'message', projectId: P }, { kind: 'agent', id: pm.id }] },
      { route: 'POST /api/sim/tracker', run: () => call('POST', '/sim/tracker', { key: 'DEMO-2', title: 'Новая из трекера', projectId: P }), want: [{ kind: 'meta', id: 'DEMO-2' }, { kind: 'agent', id: pm.id }] },
    ];
    // every mutating route of the app is in the table
    const routes = new Set(f.app.routes.filter((r) => !['GET', 'ALL'].includes(r.method)).map((r) => `${r.method} ${r.path}`));
    expect([...routes].sort()).toEqual(cases.map((x) => x.route).sort());
    for (const k of cases) {
      const { seen, result } = await watch(k.run);
      const status = (result as { status: number }).status;
      if (!k.route.includes('secrets')) expect(status, `${k.route}: ${JSON.stringify((result as any).json)}`).toBeLessThan(300);
      if (k.want === 'none') { expect(seen, `${k.route}: ${show(seen)}`).toEqual([]); continue; }
      for (const w of k.want) expect(has(seen, w), `${k.route} → ${JSON.stringify(w)}; got ${show(seen)}`).toBe(true);
    }
  });

  it('every agent tool tells the console what it changed, and a reading one tells nothing', async () => {
    const f = await fixture(); const { team, db, watch, p, pm, lead, dasha, dima, vera, ira } = f;
    const P = p.id;
    const as = (a: Agent, tool: string, args: Record<string, unknown>) => async () => { const r = await callTool(TOOLS.find((t) => t.name === tool)!, { team, agent: a }, args); if (r.isError) throw new Error(`${tool}: ${r.text}`); try { return JSON.parse(r.text); } catch { return r.text; } };
    const sameAs = { klass: 'process', reversible: true, importance: 'low', confidence: 0.6, proposed_pivotal: false, proposed_decider: { kind: 'self' } };
    const t0 = team.createTask({ projectId: P, title: 'Основная', assigneeId: dasha.id }, OWNER);
    const tObs = team.createTask({ projectId: P, title: 'Ненужная' }, OWNER);
    const tOwn = team.createTask({ projectId: P, title: 'Сама', assigneeId: dasha.id }, OWNER); team.setTaskStatus(tOwn.id, 'in_progress', OWNER);
    const tCheck = team.createTask({ projectId: P, title: 'На приёмку', assigneeId: dima.id }, OWNER); team.setTaskStatus(tCheck.id, 'verify', OWNER);
    const tClose = team.createTask({ projectId: P, title: 'Закрыть', assigneeId: dasha.id }, OWNER);
    const tExec = team.createTask({ projectId: P, title: 'Исполнителю', assigneeId: dasha.id }, OWNER);
    const tReview = team.createTask({ projectId: P, title: 'Ревью PR #42', assigneeId: dasha.id }, OWNER);
    const tStop = team.createTask({ projectId: P, title: 'Остановить', assigneeId: dasha.id }, OWNER);
    const tRework = team.createTask({ projectId: P, title: 'Доработать', assigneeId: dasha.id }, OWNER);
    const tLand = team.createTask({ projectId: P, title: 'Слить', assigneeId: dasha.id }, OWNER);
    const tPkg = team.createTask({ projectId: P, title: 'В пакет', assigneeId: dima.id }, OWNER); team.setTaskStatus(tPkg.id, 'verify', OWNER);
    for (const t of [tStop, tRework, tLand]) db.update('tasks', t.id, { intake: { ready: true, gaps: [] } });
    f.executor.plan = [];
    for (const t of [tRework, tLand]) { await team.exec.start(t.id, dasha.id, 'сделай'); }
    await team.exec.sync(); team.setTaskStatus(tLand.id, 'done', OWNER);
    f.executor.plan = [{ kind: 'approve_plan', title: 'План', summary: 'готов', payload: { planMd: '1' }, allowed: ['approve', 'request_changes', 'abort'] }];
    await team.exec.start(tStop.id, dasha.id, 'сделай');
    const awaitLead = team.decisions.propose({ projectId: P, agentId: dasha.id, title: 'Какой кэш', context: '', options: [{ key: 'A', label: 'LRU' }, { key: 'B', label: 'нет' }], recommendation: 'A', rationale: '', klass: 'architecture', reversible: true, importance: 'low', confidence: 0.5, proposedPivotal: false, proposedDecider: { kind: 'agent', id: lead.id } });
    team.decisions.classify(awaitLead.id, { pivotal: false, decider: { kind: 'agent', id: lead.id } });
    const sent = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Ответишь?' }); await team.gateway.approve(sent.id);
    const goal = team.goals.create({ projectId: P, title: 'Цель' }, OWNER);
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aya-changes-')), 'report.txt'); fs.writeFileSync(file, 'отчёт'); dirs.push(path.dirname(file));
    let created: any = {};
    const gapToClose = team.reportGap(dasha.id, { what: 'Прогнать нагрузочный тест', needed: 'стенд под нагрузку' }).gap;

    const cases: { tool: string; run: () => Promise<unknown>; want: Want[] | 'none' | 'error'; note?: string }[] = [
      { tool: 'team_roster', run: as(pm, 'team_roster', {}), want: 'none' },
      { tool: 'task_list', run: as(pm, 'task_list', {}), want: 'none' },
      { tool: 'task_get', run: as(pm, 'task_get', { task_id: t0.id }), want: 'none' },
      { tool: 'task_create', run: async () => { created.task = await as(pm, 'task_create', { title: 'От ПМ', description: 'что сделать' })(); }, want: [{ kind: 'task', projectId: P }] },
      { tool: 'task_assign', run: as(lead, 'task_assign', { task_id: t0.id, assignee: 'Дима' }), want: [{ kind: 'task', id: t0.id, projectId: P }, { kind: 'agent', projectId: P }] },
      { tool: 'task_update', run: as(dima, 'task_update', { task_id: t0.id, status: 'in_progress', note: 'взял' }), want: [{ kind: 'task', id: t0.id, projectId: P }] },
      { tool: 'task_mark_obsolete', run: as(pm, 'task_mark_obsolete', { task_id: tObs.id, reason: 'не нужна' }), want: [{ kind: 'task', id: tObs.id, projectId: P }] },
      { tool: 'task_intake', run: as(dasha, 'task_intake', { task_id: tExec.id, ready: true, gaps: [] }), want: [{ kind: 'task', id: tExec.id, projectId: P }] },
      { tool: 'precedent_search', run: as(dasha, 'precedent_search', { query: 'кэш' }), want: 'none' },
      { tool: 'decision_propose', run: async () => { created.decision = await as(dasha, 'decision_propose', { title: 'Формат дат', context: 'нужен формат', options: [{ key: 'A', label: 'ISO' }, { key: 'B', label: 'unix' }], recommendation: 'A', rationale: 'стандарт', ...sameAs, proposed_decider: { kind: 'owner' } })(); }, want: [{ kind: 'decision', projectId: P }] },
      { tool: 'decision_withdraw', run: () => as(dasha, 'decision_withdraw', { decision_id: created.decision.decision.id, why: 'вопрос отпал' })(), want: [{ kind: 'decision', projectId: P }] },
      { tool: 'correspondence', run: as(pm, 'correspondence', { persona: 'Ира' }), want: 'none' },
      { tool: 'decision_get', run: as(lead, 'decision_get', { decision_id: awaitLead.id }), want: 'none' },
      { tool: 'decision_decide', run: as(lead, 'decision_decide', { decision_id: awaitLead.id, chosen: 'A', comment: 'так проще' }), want: [{ kind: 'decision', id: awaitLead.id, projectId: P }] },
      { tool: 'style_guide', run: as(pm, 'style_guide', { persona: 'Ира' }), want: 'none' },
      { tool: 'message_send', run: async () => { created.message = await as(pm, 'message_send', { persona: 'Ира', kind: 'question', text: 'Нужен ли экспорт?' })(); }, want: [{ kind: 'message', projectId: P }] },
      { tool: 'message_withdraw', run: () => as(pm, 'message_withdraw', { message_id: created.message.message_id, why: 'уже ответили' })(), want: [{ kind: 'message', projectId: P }] },
      { tool: 'message_settle', run: as(pm, 'message_settle', { message_id: sent.id, why: 'ответили устно' }), want: [{ kind: 'message', id: sent.id, projectId: P }] },
      { tool: 'task_submit', run: as(dasha, 'task_submit', { task_id: tOwn.id, branch: 'feature/x', pr_url: 'https://github.com/acme/app/pull/7', summary: 'сделано и проверено локально' }), want: [{ kind: 'task', id: tOwn.id, projectId: P }] },
      { tool: 'alarm_set', run: async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-sounds-')); fs.writeFileSync(path.join(dir, 'siren.wav'), 'x');
        team.alarms.dir = dir; team.alarms.ringer = async () => {};
        created.alarm = await as(pm, 'alarm_set', { when: '2099-01-01T09:00', title: 'Звонок: Daily' })();
      }, want: 'none' },
      { tool: 'alarm_list', run: as(pm, 'alarm_list', {}), want: 'none' },
      { tool: 'alarm_cancel', run: () => as(pm, 'alarm_cancel', { alarm_id: created.alarm.alarm_id })(), want: 'none' },
      { tool: 'artifact_read', run: async () => {
        const real = globalThis.fetch;
        globalThis.fetch = (async (u: string) => new Response(String(u).startsWith('https://claude.ai/') ? '<html data-frame-uchost="ab-1.frame.claudeusercontent.com"></html>' : '<p>Описание фикса</p>')) as typeof fetch;
        try { return await as(pm, 'artifact_read', { url: 'https://claude.ai/artifact/Fix1' })(); } finally { globalThis.fetch = real; }
      }, want: 'none' },
      { tool: 'outside_read', run: as(pm, 'outside_read', { request: 'прочитай канал', reason: 'нужно для задачи' }), want: [{ kind: 'message', projectId: P }] },
      { tool: 'outside_call', run: as(pm, 'outside_call', { server: 'Acme Notes', tool: 'notes_search', params: { q: 'релиз' }, why: 'нужно для задачи' }), want: 'none', note: 'no hand in tests: hand_off; its log row is not a change the console is told about, as for every new log row' },
      { tool: 'agent_message', run: as(pm, 'agent_message', { to: 'Тимур', text: 'посмотри задачу' }), want: [{ kind: 'agent', id: lead.id, projectId: P }] },
      { tool: 'memory_append', run: async () => { await as(pm, 'memory_append', { scope: 'agent', text: 'своё' })(); await as(pm, 'memory_append', { scope: 'project', text: 'общее' })(); await as(pm, 'memory_append', { scope: 'role', text: 'роли' })(); }, want: [{ kind: 'agent', id: pm.id, projectId: P }, { kind: 'project', id: P }, { kind: 'meta', id: pm.roleId }] },
      { tool: 'memory_read', run: as(pm, 'memory_read', { slug: 'notes' }), want: 'none' },
      { tool: 'memory_search', run: as(pm, 'memory_search', { query: 'общее' }), want: 'none', note: 'the search index is written quietly: nothing the console shows' },
      { tool: 'tracker_list', run: as(pm, 'tracker_list', {}), want: 'none' },
      { tool: 'tracker_get', run: as(pm, 'tracker_get', { key: 'DEMO-1' }), want: 'none' },
      { tool: 'pause_list', run: as(pm, 'pause_list', {}), want: 'none' },
      { tool: 'ticket_pause', run: async () => { created.pause = await as(pm, 'ticket_pause', { key: 'DEMO-8', reason: 'владелец сказал подождать' })(); }, want: [{ kind: 'meta', id: 'pauses', projectId: P }] },
      { tool: 'pause_extend', run: () => as(lead, 'pause_extend', { pause_id: created.pause.id, review_on: localDay(new Date(Date.now() + 10 * 86_400_000)) })(), want: [{ kind: 'meta', id: 'pauses', projectId: P }] },
      { tool: 'pause_lift', run: () => as(pm, 'pause_lift', { pause_id: created.pause.id })(), want: [{ kind: 'meta', id: 'pauses', projectId: P }] },
      { tool: 'tracker_create', run: as(pm, 'tracker_create', { project: 'DEMO', title: 'Новая задача', description: 'Что сделать' }), want: [{ kind: 'message', projectId: P }], note: 'a new issue waits for the owner like a comment' },
      { tool: 'tracker_update', run: async () => { await as(pm, 'tracker_update', { key: 'DEMO-1', comment: 'взяли в работу' })(); await as(pm, 'tracker_update', { key: 'DEMO-1', attachment: file })(); }, want: [{ kind: 'message', projectId: P }], note: 'an attachment waits for the owner like a comment' },
      { tool: 'review_request', run: as(lead, 'review_request', { pr_url: 'https://github.com/acme/app/pull/9' }), want: [{ kind: 'message', projectId: P }] },
      { tool: 'review_mark', run: as(lead, 'review_mark', { pr_url: 'https://github.com/acme/app/pull/9', slack_ts: '500.000001' }), want: [{ kind: 'message', projectId: P }] },
      { tool: 'executor_start', run: as(dasha, 'executor_start', { task_id: tExec.id, prompt: 'сделай' }), want: [{ kind: 'task', id: tExec.id, projectId: P }] },
      { tool: 'executor_review', run: as(dasha, 'executor_review', { task_id: tReview.id, pr_number: 42 }), want: [{ kind: 'task', id: tReview.id, projectId: P }] },
      { tool: 'executor_status', run: as(dasha, 'executor_status', { task_id: tExec.id }), want: 'none' },
      { tool: 'executor_say', run: async () => { db.quiet(() => db.update('tasks', tExec.id, { executorStatus: 'running' })); return as(dasha, 'executor_say', { task_id: tExec.id, text: 'учти новое правило владельца' })(); }, want: 'none', note: 'only an event: nothing the console shows changed' },
      { tool: 'checkpoint_get', run: async () => { await team.exec.sync(); created.cp = db.one<{ id: string }>('checkpoints', 'task_id = ?', tExec.id); return as(lead, 'checkpoint_get', { checkpoint_id: created.cp.id })(); }, want: [{ kind: 'checkpoint', projectId: P }], note: 'the sync before it writes the checkpoint; the read itself writes nothing' },
      { tool: 'checkpoint_answer', run: () => as(lead, 'checkpoint_answer', { checkpoint_id: created.cp.id, decision: 'approve', rationale: 'план хороший', ...sameAs })(), want: [{ kind: 'decision', projectId: P }, { kind: 'checkpoint', projectId: P }] },
      { tool: 'executor_stop', run: as(dasha, 'executor_stop', { task_id: tStop.id, why: 'сделаю сама быстрее' }), want: [{ kind: 'task', id: tStop.id, projectId: P }] },
      { tool: 'executor_rework', run: async () => { db.quiet(() => db.update('tasks', tRework.id, { status: 'verify' })); return as(dasha, 'executor_rework', { task_id: tRework.id, text: 'поправь тесты' })(); }, want: [{ kind: 'task', id: tRework.id, projectId: P }] },
      { tool: 'task_close', run: as(dasha, 'task_close', { task_id: tClose.id, result: 'ветка создана, проверено' }), want: [{ kind: 'task', id: tClose.id, projectId: P }] },
      { tool: 'task_land', run: as(lead, 'task_land', { task_id: tLand.id }), want: [{ kind: 'task', id: tLand.id, projectId: P }] },
      { tool: 'pr_land', run: as(lead, 'pr_land', { pr_url: 'https://github.com/acme/app/pull/9', why: 'владелец поручил слить' }), want: 'error', note: 'needs the code host; writes only an event when it works' },
      { tool: 'executor_update', run: as(lead, 'executor_update', {}), want: 'error', note: 'needs the executor\'s self-update; when set up it writes an internal setting and an event, nothing the console shows' },
      { tool: 'package_create', run: async () => { created.pkg = await as(pm, 'package_create', { title: 'Пакет', task_ids: [tPkg.id] })(); }, want: [{ kind: 'meta', projectId: P }, { kind: 'task', id: tPkg.id, projectId: P }] },
      { tool: 'package_mark_sent', run: () => as(pm, 'package_mark_sent', { package_id: created.pkg.package_id })(), want: [{ kind: 'meta', projectId: P }] },
      { tool: 'package_result', run: () => as(pm, 'package_result', { package_id: created.pkg.package_id, passed: true, notes: 'всё ок' })(), want: [{ kind: 'meta', projectId: P }, { kind: 'task', id: tPkg.id, projectId: P }] },
      { tool: 'person_propose', run: as(pm, 'person_propose', { name: 'Пётр Новиков', why: 'решает вопросы оплаты', source: 'тред в канале, вчера' }), want: [{ kind: 'meta', projectId: P }] },
      { tool: 'remind_me', run: as(pm, 'remind_me', { when: '2099-01-01T09:00', title: 'Напомнить', text: 'напомнить владельцу про релиз' }), want: [{ kind: 'meta', projectId: P }] },
      { tool: 'routine_set', run: async () => { created.routine = await as(pm, 'routine_set', { title: 'Каждое утро', text: 'присылать сводку владельцу', at: '09:00' })(); }, want: [{ kind: 'meta', projectId: P }] },
      { tool: 'watch_set', run: as(pm, 'watch_set', { title: 'Доски целей', text: 'обнови доски целей, если они изменились', every_minutes: 60, sources: [{ kind: 'goals' }] }), want: [{ kind: 'meta', projectId: P }] },
      { tool: 'routine_watch', run: async () => as(pm, 'routine_watch', { id: created.routine.routine, sources: [{ kind: 'goals' }] })(), want: [{ kind: 'meta', projectId: P }] },
      { tool: 'routine_list', run: as(pm, 'routine_list', {}), want: 'none' },
      { tool: 'routine_off', run: async () => { const list = await as(pm, 'routine_list', {})(); return as(pm, 'routine_off', { id: String(list[0]?.id ?? list.routines?.[0]?.id ?? created.routine.id), why: 'не нужно' })(); }, want: [{ kind: 'meta', projectId: P }] },
      { tool: 'owner_report', run: as(pm, 'owner_report', { text: 'Заказчик перенёс срок на неделю' }), want: [{ kind: 'meta', id: 'reports', projectId: P }] },
      { tool: 'report_settle', run: async () => { const open = await as(pm, 'report_settle', {})(); return as(pm, 'report_settle', { report_id: open.open[0].report_id, why: 'владелец уже знает' })(); }, want: [{ kind: 'meta', projectId: P }] },
      { tool: 'slack_react', run: async () => { const inc = team.db.all<{ id: string }>('messages', "direction = 'in' AND channel = 'slack' AND external_id IS NOT NULL")[0]; return as(pm, 'slack_react', inc ? { message_id: inc.id, emoji: 'ok_hand' } : { channel_id: 'C0PODCHAN1', ts: '300.000001', emoji: 'ok_hand' })(); }, want: [{ kind: 'message', projectId: P }] },
      { tool: 'thread_reply', run: as(pm, 'thread_reply', { channel_id: 'C0PODCHAN1', thread_ts: '300.000001', text: 'Да, работает' }), want: [{ kind: 'message', projectId: P }] },
      { tool: 'escalate', run: as(dasha, 'escalate', { what: 'Настроить мониторинг ошибок', needed: 'токен доступа к мониторингу' }), want: [{ kind: 'meta', projectId: P }] },
      { tool: 'task_accept', run: as(vera, 'task_accept', { task_id: tCheck.id, passed: true, notes: 'собрал и прошёл сценарий целиком' }), want: [{ kind: 'task', id: tCheck.id, projectId: P }] },
      { tool: 'goal_list', run: as(pm, 'goal_list', {}), want: 'none' },
      { tool: 'goal_create', run: as(pm, 'goal_create', { title: 'Вторая цель', done_criterion: 'в проде' }), want: [{ kind: 'goal', projectId: P }] },
      { tool: 'goal_layout_set', run: as(pm, 'goal_layout_set', { goal_id: goal.id, layout: { tracks: [{ title: 'Бэкенд', items: [] }], assembly: [] } }), want: [{ kind: 'goal', id: goal.id, projectId: P }] },
      { tool: 'goal_widget_get', run: as(pm, 'goal_widget_get', { goal_id: goal.id }), want: 'none' },
      // an agent closes a gap itself (main after 13ad59c): the gap changes, its author is woken
      ...(TOOLS.some((t) => t.name === 'escalation_close') ? [{ tool: 'escalation_close', run: as(pm, 'escalation_close', { escalation_id: gapToClose.id, note: 'стенд нашёлся у соседней команды' }), want: [{ kind: 'meta' as const, id: gapToClose.id, projectId: P }, { kind: 'agent' as const, id: dasha.id, projectId: P }] }] : []),
    ];
    expect(cases.map((c) => c.tool).sort()).toEqual(TOOLS.map((t) => t.name).sort());
    for (const k of cases) {
      const { seen, error } = await watch(k.run);
      if (k.want === 'error') { expect(error, k.tool).toBeTruthy(); expect(seen, k.tool).toEqual([]); continue; }
      expect(error, `${k.tool}: ${String(error)}`).toBeNull();
      if (k.want === 'none') { expect(seen, `${k.tool}: ${show(seen)}`).toEqual([]); continue; }
      for (const w of k.want) expect(has(seen, w), `${k.tool} → ${JSON.stringify(w)}; got ${show(seen)}`).toBe(true);
    }
  });

  it('carries the owner\'s presses in Telegram and his voice to the console too', async () => {
    const f = await fixture(); const { team, watch, p, pm, ira, oleg } = f;
    const m = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'Через Telegram?' });
    let r = await watch(() => tgAct(team, `m+:${m.id}`));
    expect(has(r.seen, { kind: 'message', id: m.id, projectId: p.id })).toBe(true);
    const m2 = await team.gateway.submit({ agentId: pm.id, personaId: ira.id, kind: 'question', text: 'А это?' });
    r = await watch(() => tgAct(team, `m-:${m2.id}`, 'не нужно'));
    expect(has(r.seen, { kind: 'message', id: m2.id })).toBe(true);
    await team.gateway.submit({ agentId: pm.id, personaId: oleg.id, kind: 'question', text: 'Олегу' });
    r = await watch(() => tgAct(team, `c+:${pm.id}:${oleg.id}`));
    expect(has(r.seen, { kind: 'message', id: `contact:${pm.id}:${oleg.id}`, projectId: p.id })).toBe(true);
    // the owner's voice to the project's bot becomes an assignment of its lead agent
    team.db.update('projects', p.id, { telegram: { tokenEnv: 'OWN_BOT', chatId: '42' } });
    const queue: BotUpdate[] = [{ updateId: 1, chatId: '42', text: null, voice: { seconds: 3, at: now(), fileId: 'v1' } }];
    const fsMod = await import('node:fs');
    const api: BotApi = {
      updates: async (_t, offset, _s, signal) => { await new Promise((res) => setTimeout(res, 5)); if (signal.aborted) throw new Error('aborted'); return queue.splice(0).filter((u) => u.updateId >= offset); },
      target: () => ({ send: async () => {} }), username: async () => 'own_bot', answer: async () => {}, edit: async () => {},
      download: async (_t, fileId, dir) => { const file = path.join(dir, `${fileId}.oga`); fsMod.writeFileSync(file, fileId); return file; },
    };
    const bots = new ProjectBots(team, 'http://console', api, (n) => (n === 'OWN_BOT' ? 'tok' : undefined), async () => 'Проверь, что с релизом');
    r = await watch(async () => { bots.sync(); for (let i = 0; i < 50 && !team.db.query("SELECT 1 FROM wakeups WHERE reason = 'owner_note'").length; i++) await new Promise((res) => setTimeout(res, 20)); });
    bots.stop?.();
    expect(has(r.seen, { kind: 'assignment', projectId: p.id }), show(r.seen)).toBe(true);
  });

  it('sends a burst of writes as one batch, with its epoch, and a reconnect sees where it stands', async () => {
    const c = makeTeam(); c.runtime.stop();
    const changes = new Changes(c.team, 50);
    const p = createProject(c.team, { name: 'Пачка', goal: 'цель', executor: 'fake', start: false });
    const batches: any[] = []; changes.on((b) => batches.push(b));
    const start = changes.hello();
    const t = c.team.createTask({ projectId: p.id, title: 'Раз' }, OWNER);
    for (let i = 0; i < 5; i++) c.team.updateTask(t.id, { priority: i }, OWNER);
    expect(batches).toEqual([]);   // nothing goes out before the interval
    await new Promise((r) => setTimeout(r, 80));
    expect(batches.length).toBe(1);
    expect(batches[0].epoch).toBe(c.db.epoch);
    expect(batches[0].items.filter((x: ChangeItem) => x.kind === 'task' && x.id === t.id)).toHaveLength(1);   // the same task once
    expect(batches[0].rev).toBeGreaterThan(start.rev);
    // a client that saw rev R and comes back to a stream that says rev R missed nothing; any other number, it reads again
    expect(changes.hello()).toEqual({ epoch: c.db.epoch, rev: batches[0].rev });
    c.db.setSetting('telegram.offset.x', '5');   // an internal setting: the console is not told
    await new Promise((r) => setTimeout(r, 80));
    expect(batches.length).toBe(1); expect(changes.hello().rev).toBe(batches[0].rev);
    // another process has another epoch
    const other = makeTeam(); expect(other.db.epoch).not.toBe(c.db.epoch);
    changes.stop();
  });

  it('lets no file of the service write to the database past the Db', () => {
    const dir = path.join(__dirname, '..', 'src');
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.ts') && x !== 'db.ts')) {
      const text = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/\.raw\b/);
      expect(text, f).not.toMatch(/new DatabaseSync|from 'node:sqlite'/);
    }
  });
});
