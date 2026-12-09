import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { CLASS_TITLES, DECISION_CLASSES, TASK_STATUSES, type Agent, type AgentRun, type Message, type Package, type Project, type Role, type Task, type Wakeup } from './types.js';
import { OWNER, TeamError, type Team } from './team.js';
import { newId, now } from './db.js';
import { MockTracker } from './gateway.js';
import { builtinPrompt, createPersona, createProject } from './seed.js';
import { REVERT_REASONS, type Setup } from './knowledge.js';
import { REASON_TITLES, rolePromptText, type Runtime } from './runtime.js';
import { TOOLS, WEB_TOOLS } from './tools.js';

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };

const klass = z.enum(DECISION_CLASSES);
const decider = z.object({ kind: z.enum(['self', 'agent', 'persona', 'owner']), id: z.string().nullable().optional() });
const scope = z.enum(['all', 'role', 'persona']);
/** A bot of a project: the name of the variable that holds its token, and the one chat it listens to. */
const projectTelegram = z.object({ tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'имя ключа, вида OWN_BOT_TOKEN'), chatId: z.string().regex(/^-?\d+$/, 'числовой идентификатор чата') });
/** An outside tool server of a role. `team` is the name of aya's own server and cannot be taken. */
const roleMcp = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/, 'латинские строчные буквы, цифры, «-» и «_»').refine((n) => n !== 'team', 'имя team занято инструментами команды'),
  command: z.string().trim().min(1), args: z.array(z.string()).default([]), env: z.record(z.string(), z.string()).default({}),
  tools: z.array(z.string().regex(/^[\w-]+$/)).min(1, 'перечисли инструменты, которые роли можно вызывать'),
});
/** What the owner may set on a role besides its memory and text. */
const roleBody = z.object({
  title: z.string().trim().min(1).optional(), responsibilities: z.string().optional(),
  tools: z.array(z.string()).refine((t) => t.every((n) => WEB_TOOLS.includes(n) || TOOLS.some((x) => x.name === n)), 'неизвестный инструмент команды').optional(),
  canDecide: z.array(z.enum(DECISION_CLASSES)).optional(),
  mcp: z.array(roleMcp).refine((l) => new Set(l.map((m) => m.name)).size === l.length, 'имена серверов повторяются').optional(),
});
const personaBody = z.object({
  name: z.string().min(1), title: z.string().optional(), expertise: z.string().optional(), channel: z.string().optional(), address: z.string().optional(), timezone: z.string().nullable().optional(),
  responseHours: z.number().positive().optional(), contactLimitPerWeek: z.number().int().positive().nullable().optional(), classesRequired: z.array(klass).optional(), classesAdvisory: z.array(klass).optional(),
  substituteOn: z.boolean().optional(), substituteClasses: z.array(klass).optional(), notes: z.string().optional(),
});

/** What a read brought back is raw Slack output, often tens of thousands of characters: the console shows its beginning, the full text stays with the agent. */
const CLIP = 4000;
const clipText = (t: string | null) => (t && t.length > CLIP ? `${t.slice(0, CLIP)}\n\n[в консоли показано начало: ${CLIP} из ${t.length} знаков]` : t);
const clipRead = (m: Message): Message => {
  const x = m.kind === 'read' && m.direction === 'in' ? { ...m, draftText: clipText(m.draftText) ?? '', finalText: clipText(m.finalText) } : m;
  // a message gone or come unchanged carries its text twice: the console shows the final one
  return (x.status === 'sent' || x.status === 'received') && x.finalText && x.finalText === x.draftText ? { ...x, draftText: '' } : x;
};

function safeEq(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }

export function ensureToken(team: Team): string {
  let t = team.db.setting('token');
  if (!t) { t = crypto.randomBytes(24).toString('base64url'); team.db.setSetting('token', t); }
  return t;
}

export function createHttpApp(team: Team, runtime: Runtime) {
  const token = ensureToken(team);
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof TeamError) return c.json({ error: err.message }, err.status as 400);
    if (err instanceof z.ZodError) return c.json({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }, 400);
    console.error(`[http] ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: err.message }, 500);
  });

  // ?t=<token> sets the cookie once; after that the cookie or a Bearer header is accepted
  app.use('*', async (c, next) => {
    const t = c.req.query('t');
    if (t) {
      if (!safeEq(t, token)) return c.text('bad token', 401);
      setCookie(c, 'aya_token', t, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 30 });
      const u = new URL(c.req.url); u.searchParams.delete('t');
      return c.redirect(u.pathname + (u.search || ''));
    }
    await next();
  });
  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/health') return next();
    const auth = c.req.header('authorization'); const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined; const cookie = getCookie(c, 'aya_token');
    if ((bearer && safeEq(bearer, token)) || (cookie && safeEq(cookie, token))) return next();
    return c.json({ error: 'unauthorized' }, 401);
  });

  app.get('/api/health', (c) => c.json({ ok: true, name: 'aya' }));

  // ------------------------------------------------------------------ everything the UI shows, in one read
  const { db } = team;
  // assignments the owner wants to keep in sight: they stay on the page however many came after
  const pins = (): string[] => { try { return JSON.parse(db.setting('assignments.pinned') ?? '[]') as string[]; } catch { return []; } };
  const assignmentsOf = (agents: Agent[]) => { const pinned = pins(); const ids = agents.map((a) => a.id); const marks = (xs: string[]) => xs.map(() => '?').join(',') || "''";
    const cols = 'id, agent_id agentId, payload, status, created_at createdAt, started_at startedAt';
    const recent = db.query<{ id: string; agentId: string; payload: string; status: string; createdAt: string; startedAt: string | null }>(`SELECT ${cols} FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks(ids)}) ORDER BY created_at DESC LIMIT 200`, ...ids);
    const kept = pinned.length ? db.query<(typeof recent)[number]>(`SELECT ${cols} FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks(ids)}) AND id IN (${marks(pinned)})`, ...ids, ...pinned).filter((w) => !recent.some((r) => r.id === w.id)) : [];
    return [...recent, ...kept].map((w) => {
    const p = JSON.parse(w.payload) as { text?: string; taskId?: string | null };
    const run = w.startedAt ? db.one<AgentRun>('agent_runs', 'agent_id = ? AND started_at >= ? ORDER BY started_at', w.agentId, w.startedAt) : undefined;
    return { id: w.id, agentId: w.agentId, text: p.text ?? '', taskId: p.taskId ?? null, createdAt: w.createdAt, status: w.status === 'queued' ? 'queued' : !run || run.status === 'running' ? 'running' : run.status, answer: run && run.status !== 'running' ? run.summary : '', error: run?.error ?? null, answeredAt: run?.endedAt ?? null, costUsd: run?.costUsd ?? 0, pinned: pinned.includes(w.id) };
  }); };
  app.post('/api/assignments/:id/pin', async (c) => {
    const b = z.object({ pinned: z.boolean() }).parse(await c.req.json()); const id = c.req.param('id');
    if (!db.query("SELECT id FROM wakeups WHERE id = ? AND reason = 'owner_note'", id).length) throw new TeamError('поручение не найдено', 404);
    db.setSetting('assignments.pinned', JSON.stringify(b.pinned ? [...new Set([...pins(), id])] : pins().filter((x) => x !== id)));
    return c.json({ ok: true, pinned: b.pinned });
  });
  /** The owner's assignments of every project in one list: what a page outside the console shows. */
  app.get('/api/assignments', (c) => {
    const projects = db.all<Project>('projects'); const all = db.all<Agent>('agents');
    const name = (id: string) => projects.find((p) => p.id === id)?.name ?? '';
    // what stands still until the owner acts, in any project
    const waiting = [
      ...projects.flatMap((p) => team.decisions.list(p.id).filter((d) => d.status === 'candidate' || (d.status === 'awaiting' && d.decider?.kind === 'owner')).map((d) => { const t = d.taskId ? db.get<Task>('tasks', d.taskId) : undefined; return {
        projectId: p.id, project: p.name, kind: 'decision' as const, page: 'decisions', id: d.id, title: d.title, at: d.createdAt, status: d.status,
        by: all.find((a) => a.id === d.agentId)?.alias ?? '', context: d.context, rationale: d.rationale, options: d.options, recommendation: d.recommendation,
        proposedPivotal: d.proposedPivotal, proposedDecider: d.proposedDecider, proposedDeciderName: d.proposedDecider.kind === 'self' ? all.find((a) => a.id === d.agentId)?.alias ?? 'агент' : d.proposedDecider.kind === 'agent' ? all.find((a) => a.id === d.proposedDecider.id)?.alias ?? 'агент' : d.proposedDecider.kind === 'persona' && d.proposedDecider.id ? team.persona(d.proposedDecider.id).name : 'владелец',
        executorUrl: t ? team.exec.pageUrl(t) : null, prUrl: t?.prUrl ?? null }; })),
      ...projects.flatMap((p) => team.gateway.messages(p.id, 'pending_approval').map((m) => ({ projectId: p.id, project: p.name, kind: 'message' as const, page: 'messages', id: m.id, at: m.createdAt, title: m.draftText.replace(/\s+/g, ' ').slice(0, 200), draft: m.draftText,
        by: all.find((a) => a.id === m.agentId)?.alias ?? '', to: m.action?.type === 'tracker_update' ? `трекер ${m.action.key}` : m.action?.type === 'thread_reply' ? `тред в канале ${m.action.conversation}` : m.action ? 'канал ревью' : m.kind === 'read' ? 'чтение Slack' : m.personaId ? team.persona(m.personaId).name : '' }))),
      // finished work the owner merges himself: it goes nowhere until he does
      ...projects.filter((p) => p.mergeBy === 'owner').flatMap((p) => team.tasks(p.id).filter((t) => (t.executorRef || t.prUrl) && !t.merged && (t.status === 'verify' || t.status === 'done')).map((t) => ({
        projectId: p.id, project: p.name, kind: 'merge' as const, page: 'tasks', id: t.id, title: t.title, at: t.updatedAt, status: t.status, prUrl: t.prUrl, executorUrl: team.exec.pageUrl(t),
        by: t.assigneeId ? all.find((a) => a.id === t.assigneeId)?.alias ?? '' : '', into: t.workBase ?? p.baseBranch ?? 'основная ветка', accepted: t.status === 'done' }))),
      ...team.personProposals('proposed').map((x) => ({ projectId: x.projectId, project: name(x.projectId), kind: 'person' as const, page: 'personas', id: x.id, title: `${x.name}${x.title ? `, ${x.title}` : ''}`, at: x.createdAt, by: all.find((y) => y.id === x.agentId)?.alias ?? '', expertise: x.expertise, why: x.why, source: x.source, address: x.address, similarTo: x.similarTo })),
      ...team.gateway.contacts().filter((x) => x.status === 'pending').map((x) => { const a = all.find((y) => y.id === x.agentId); return a ? { projectId: a.projectId, project: name(a.projectId), kind: 'contact' as const, page: 'messages', agentId: x.agentId, personaId: x.personaId, title: `${a.alias} → ${team.persona(x.personaId).name}`, at: x.createdAt } : null; }).filter((x): x is NonNullable<typeof x> => !!x),
    ];
    return c.json({ exportedAt: new Date().toISOString(), waiting, assignments: assignmentsOf(all).map((x) => { const a = all.find((y) => y.id === x.agentId)!; return { ...x, agent: a.alias, role: team.role(a.roleId).title, projectId: a.projectId, project: name(a.projectId) }; }),
      // what the teams had no means to do: things to add to the tool, not questions to answer
      gaps: team.gaps(undefined, 'open').map((g) => ({ ...g, project: name(g.projectId), agent: all.find((a) => a.id === g.agentId)?.alias ?? '', task: g.taskId ? db.get<Task>('tasks', g.taskId)?.title ?? null : null })),
      // what the agents wanted the owner to know at once, the latest first
      reports: team.openReports().map((e) => ({ id: e.id, at: e.ts, projectId: e.projectId, project: e.projectId ? name(e.projectId) : '', agent: all.find((a) => a.id === e.actorId)?.alias ?? '', text: e.payload.text ?? '' })),
      // work that is with the executor right now: the owner may want to look at it there
      atExecutor: db.all<Task>('tasks', "executor_ref IS NOT NULL AND status = 'in_progress'").map((t) => ({ projectId: t.projectId, project: name(t.projectId), taskId: t.id, title: t.title, executorStatus: t.executorStatus, executorUrl: team.exec.pageUrl(t) })) });
  });

  app.get('/api/state', (c) => {
    const { db } = team;
    // every project shows its repositories as the team sees them, the single one of an older project included
    const projects = db.all<Project>('projects', '1=1 ORDER BY created_at DESC').map((p) => ({ ...p, repos: team.repos(p) }));
    const projectId = c.req.query('project') || projects[0]?.id;
    // the console shows a role's text as the agents get it, and whether the owner has replaced the built-in one
    const roles = db.all<Role>('roles').map((r) => ({ ...r, promptText: rolePromptText(r), customPrompt: !r.prompt.endsWith('.md'), builtin: !!builtinPrompt(r.name) }));
    const base = { globalMemory: team.globalMemory(), knowledge: team.knowledge.list(), revertReasons: REVERT_REASONS, learning: team.knowledge.status(), projects, projectId: projectId ?? null, roles, personas: team.personas(), classes: CLASS_TITLES, taskStatuses: TASK_STATUSES, reasonTitles: REASON_TITLES, lessons: team.gateway.lessons(), approvalRules: team.gateway.approvalRules(), tracker: db.all('tracker_issues', '1=1 ORDER BY key'), nodes: db.all('nodes') };
    if (!projectId) return c.json(base);
    const agents = team.agents(projectId).map((a) => ({
      ...a, running: runtime.isRunning(a.id),
      queued: db.all<Wakeup>('wakeups', "agent_id = ? AND status = 'queued' ORDER BY created_at", a.id).map((w) => ({ id: w.id, reason: w.reason, title: REASON_TITLES[w.reason] ?? w.reason })),
      lastRun: db.one<AgentRun>('agent_runs', 'agent_id = ? ORDER BY started_at DESC', a.id) ?? null,
      costUsd: db.query<{ s: number | null }>('SELECT SUM(cost_usd) s FROM agent_runs WHERE agent_id = ?', a.id)[0]!.s ?? 0,
    }));
    const all = team.tasks(projectId); const goalOf = team.goals.goalsOf(all);
    const tasks = all.map((t) => ({ ...t, dependsOn: team.deps(t.id), ready: team.isReady(t), goal: goalOf.get(t.id) ?? null }));
    // the goals with the counters of their widgets, from one read of the project
    const counts = team.goals.summaries(projectId);
    const goals = team.goals.list(projectId).map(({ layout: _, ...g }) => ({ ...g, counts: counts.get(g.id) }));
    const decisions = team.decisions.list(projectId).map((d) => ({ ...d, precedents: d.status === 'candidate' ? team.decisions.precedents(projectId, `${d.title} ${d.context}`, d.klass).filter((x) => x.decision.id !== d.id).map((x) => ({ id: x.decision.id, title: x.decision.title, chosen: x.decision.chosen, label: team.decisions.label(x.decision, x.decision.chosen ?? '') })) : [] }));
    const spent = agents.reduce((s, a) => s + a.costUsd, 0);
    const ownerActions = db.query<{ n: number }>("SELECT COUNT(*) n FROM events WHERE project_id = ? AND actor_kind = 'owner' AND type NOT IN ('project.created','agent.created','persona.created')", projectId)[0]!.n;
    const classified = decisions.filter((d) => d.classifiedBy === 'owner');
    const metrics = {
      spentUsd: spent, ownerActions,
      decisions: { total: decisions.length, open: decisions.filter((d) => d.status === 'candidate' || d.status === 'awaiting').length, autonomous: decisions.filter((d) => d.classifiedBy === 'autonomy').length },
      selfAssessmentMatch: classified.length ? classified.filter((d) => d.reinforcement.pivotalMatch && d.reinforcement.deciderMatch && d.reinforcement.classMatch).length / classified.length : null,
      recommendationMatch: (() => { const r = decisions.filter((d) => d.status === 'resolved'); return r.length ? r.filter((d) => d.reinforcement.recommendationMatch).length / r.length : null; })(),
      misses: decisions.filter((d) => d.classifiedBy === 'autonomy' && d.reinforcement.overridden).length,
      expertRequests: db.query<{ n: number }>("SELECT COUNT(*) n FROM messages WHERE project_id = ? AND direction = 'out' AND status = 'sent' AND kind IN ('decision_package','question')", projectId)[0]!.n,
    };
    return c.json({
      ...base, agents, tasks, goals, decisions, metrics,
      messages: team.gateway.messages(projectId).map(clipRead), contacts: team.gateway.contacts().filter((x) => agents.some((a) => a.id === x.agentId)),
      // a closed checkpoint is shown by its summary only: its plan or diff is what made the page heavy
      checkpoints: team.exec.checkpoints(projectId).map((cp) => (cp.status === 'open' || cp.status === 'proposed' ? cp : { ...cp, payload: null, response: null })), packages: db.all<Package>('packages', 'project_id = ? ORDER BY created_at DESC', projectId),
      // what the owner asked the agents for, each with the answer of the turn that took it
      assignments: assignmentsOf(agents),
      schedules: team.schedules.list(projectId).map((s) => ({ ...s, when: team.schedules.describe(s) })),
      autonomy: team.decisions.stats(projectId), autonomyLevels: db.query('SELECT role_id roleId, klass, level FROM autonomy'), projectAutonomy: projectId ? db.query('SELECT role_id roleId, klass, level FROM project_autonomy WHERE project_id = ?', projectId) : [], messageStats: team.gateway.stats(projectId),
    });
  });

  app.get('/api/events/history', (c) => c.json({ events: team.events({ since: Number(c.req.query('since') ?? 0), projectId: c.req.query('project') || undefined, taskId: c.req.query('task') || undefined, decisionId: c.req.query('decision') || undefined, limit: Number(c.req.query('limit') ?? 300) }) }));
  app.get('/api/events', (c) => streamSSE(c, async (stream) => {
    let closed = false; const queue: string[] = []; let wake: (() => void) | null = null;
    stream.onAbort(() => { closed = true; wake?.(); });
    const off = team.onEvent((e) => { queue.push(JSON.stringify(e)); wake?.(); });
    await stream.writeSSE({ event: 'hello', data: '{}' });
    try {
      while (!closed) {
        if (!queue.length) { await Promise.race([new Promise<void>((r) => { wake = r; }), new Promise<void>((r) => setTimeout(r, 15_000))]); wake = null; if (!queue.length && !closed) { await stream.writeSSE({ event: 'ping', data: '' }); continue; } }
        while (queue.length && !closed) await stream.writeSSE({ event: 'event', data: queue.shift()! });
      }
    } finally { off(); }
  }));

  // ------------------------------------------------------------------ projects, personas, agents
  app.post('/api/projects', async (c) => {
    const b = z.object({ name: z.string().min(1), goal: z.string(), repoPath: z.string().nullable().optional(), executor: z.string().optional(), pipeline: z.string().nullable().optional(), trackerProject: z.string().nullable().optional(), baseBranch: z.string().nullable().optional(), ghUser: z.string().nullable().optional(), budgetUsd: z.number().positive().nullable().optional(), mergeBy: z.enum(['owner', 'techlead']).optional(), isolated: z.boolean().optional(), team: z.array(z.object({ alias: z.string().trim().min(1), role: z.string().min(1), boss: z.string().optional() })).optional(), start: z.boolean().optional() }).parse(await c.req.json());
    if (b.repoPath && !fs.existsSync(b.repoPath)) throw new TeamError(`каталог ${b.repoPath} не найден`);
    return c.json(createProject(team, b), 201);
  });
  app.patch('/api/projects/:id', async (c) => {
    const b = z.object({ status: z.enum(['active', 'paused']).optional(), mergeBy: z.enum(['owner', 'techlead']).optional(), signature: z.enum(['full', 'role', 'none']).optional(), acceptance: z.enum(['people', 'executor']).optional(), mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(), reviewChannel: z.string().regex(/^[CG][A-Z0-9]{6,}$/, 'идентификатор канала Slack, вида C0AR331R3ED').nullable().optional(), writeChannels: z.string().regex(/^[CG][A-Z0-9]{6,}(\s*,\s*[CG][A-Z0-9]{6,})*$/, 'идентификаторы каналов Slack через запятую').nullable().optional(), integrationBranches: z.string().regex(/^[\w./-]+(\s*,\s*[\w./-]+)*$/, 'имена веток через запятую').nullable().optional(), reviewers: z.string().regex(/^[UW][A-Z0-9]{6,}(\s*,\s*[UW][A-Z0-9]{6,})*$/, 'идентификаторы пользователей Slack через запятую').nullable().optional(), announceSince: z.string().datetime().nullable().optional(), repos: z.array(z.object({ name: z.string().min(1), path: z.string().min(1), baseBranch: z.string().nullable().optional() })).optional(), name: z.string().trim().min(1).optional(), goal: z.string().optional(), memory: z.string().optional(), repoPath: z.string().nullable().optional(), baseBranch: z.string().nullable().optional(), ghUser: z.string().nullable().optional(), budgetUsd: z.number().positive().nullable().optional(), pipeline: z.string().nullable().optional(), trackerProject: z.string().nullable().optional(), policy: z.object({ denyPatterns: z.array(z.string()), maxChars: z.number().int().positive(), allowCode: z.boolean() }).optional(), isolated: z.boolean().optional(), telegram: projectTelegram.nullable().optional(), watchOwnerSlack: z.boolean().optional() }).parse(await c.req.json());
    const p = team.project(c.req.param('id'));
    if (b.repoPath && !fs.existsSync(b.repoPath)) throw new TeamError(`каталог ${b.repoPath} не найден`);
    const { status, repos, ...rest } = b;
    if (repos) { team.setRepos(p.id, repos); team.tellPm(p.id, 'owner_change', { what: `репозитории проекта: ${repos.map((r) => r.name).join(', ') || 'нет'}` }, `own:${p.id}:repos`); }
    // the single repository of an older project is edited through its own fields; in a list it is the first entry
    else if ((rest.repoPath !== undefined || rest.baseBranch !== undefined) && p.repos.length) {
      const [first, ...others] = p.repos;
      if (rest.repoPath === null) throw new TeamError('репозитории проекта меняются списком (repos)');
      team.db.update('projects', p.id, { repos: [{ ...first!, path: rest.repoPath ?? first!.path, baseBranch: rest.baseBranch === undefined ? first!.baseBranch : rest.baseBranch }, ...others] });
    }
    if (Object.keys(rest).length) { team.db.update('projects', p.id, rest); team.emit({ type: 'project.updated', projectId: p.id, actor: OWNER, summary: `Проект изменён: ${Object.keys(rest).join(', ')}`, payload: rest }); const TELL: Record<string, string> = { name: 'название', goal: 'цель', memory: 'память проекта', repoPath: 'репозиторий', baseBranch: 'ветка проекта', trackerProject: 'область в трекере', mergeBy: 'кто сливает', integrationBranches: 'интеграционные ветки', acceptance: 'кто принимает работу', pipeline: 'пайплайн исполнителя' };
      // the PM is told about what changes the team's work; switches of the gateway and the console are not its business
      const told = Object.keys(rest).filter((k) => TELL[k]).map((k) => `${TELL[k]}${['memory', 'goal'].includes(k) ? '' : `: ${String((rest as Record<string, unknown>)[k] ?? 'не задано')}`}`);
      if (told.length) team.tellPm(p.id, 'owner_change', { what: `настройки проекта (${told.join('; ')})` }, `own:${p.id}`); }
    if (status && status !== p.status) team.setProjectStatus(p.id, status);
    return c.json(team.project(p.id));
  });
  app.post('/api/personas', async (c) => c.json(createPersona(team, personaBody.parse(await c.req.json())), 201));
  app.patch('/api/personas/:id', async (c) => {
    const p = team.persona(c.req.param('id')); const b = personaBody.partial().parse(await c.req.json());
    team.db.update('personas', p.id, b);
    team.emit({ type: b.substituteOn !== undefined && b.substituteOn !== p.substituteOn ? 'persona.substitute' : 'persona.updated', actor: OWNER, summary: b.substituteOn !== undefined && b.substituteOn !== p.substituteOn ? `ИИ-подмена для ${p.name}: ${b.substituteOn ? 'включена' : 'выключена'}` : `Персона ${p.name} изменена`, payload: { personaId: p.id, ...b } });
    return c.json(team.persona(p.id));
  });
  app.patch('/api/agents/:id', async (c) => {
    const a = team.agent(c.req.param('id')); const b = z.object({ status: z.enum(['idle', 'paused']).optional(), alias: z.string().min(1).optional(), model: z.string().nullable().optional(), reportsTo: z.string().nullable().optional() }).parse(await c.req.json());
    const { status, ...rest } = b;
    if (Object.keys(rest).length) { team.db.update('agents', a.id, rest); team.emit({ type: 'agent.updated', projectId: a.projectId, actor: OWNER, summary: `${a.alias}: ${Object.keys(rest).join(', ')}`, payload: rest }); }
    if (status === 'paused') { team.setAgentStatus(a.id, 'paused'); runtime.interrupt(a.id); }
    if (status === 'idle' && a.status === 'paused') team.setAgentStatus(a.id, 'idle');
    return c.json(team.agent(a.id));
  });
  app.post('/api/agents', async (c) => {
    const b = z.object({ projectId: z.string(), alias: z.string().trim().min(1), role: z.string(), reportsTo: z.string().nullable().optional() }).parse(await c.req.json());
    const p = team.project(b.projectId); const role = team.db.one<Role>('roles', 'name = ?', b.role); if (!role) throw new TeamError(`роль ${b.role} не найдена`);
    if (team.agents(p.id).some((x) => x.alias === b.alias)) throw new TeamError(`в команде уже есть ${b.alias}`);
    if (b.reportsTo && team.agent(b.reportsTo).projectId !== p.id) throw new TeamError('начальник из другого проекта');
    const a: Agent = { id: newId('a'), alias: b.alias, roleId: role.id, projectId: p.id, nodeId: 'local', reportsTo: b.reportsTo ?? null, model: null, status: 'idle', sessionId: null, memory: '', createdAt: now() };
    team.db.insert('agents', a);
    team.emit({ type: 'agent.created', projectId: p.id, actor: OWNER, summary: `${a.alias}, ${role.title}`, payload: { agentId: a.id, role: role.name } });
    return c.json(a, 201);
  });
  app.post('/api/agents/:id/interrupt', (c) => { const a = team.agent(c.req.param('id')); runtime.interrupt(a.id); team.emit({ type: 'intervention.interrupt', projectId: a.projectId, actor: OWNER, summary: `Владелец прервал ход ${a.alias}`, payload: { agentId: a.id } }); return c.json({ ok: true }); });
  app.post('/api/agents/:id/note', async (c) => {
    const b = z.object({ text: z.string().min(1), taskId: z.string().nullable().optional() }).parse(await c.req.json());
    team.ownerNote(c.req.param('id'), b.text, b.taskId ?? null);
    return c.json({ ok: true });
  });
  app.get('/api/agents/:id/runs', (c) => c.json({ runs: team.db.all<AgentRun>('agent_runs', 'agent_id = ? ORDER BY started_at DESC LIMIT 50', c.req.param('id')) }));
  app.patch('/api/agents/:id/memory', async (c) => { const a = team.agent(c.req.param('id')); const b = z.object({ memory: z.string() }).parse(await c.req.json()); team.db.update('agents', a.id, { memory: b.memory }); team.emit({ type: 'memory.edited', projectId: a.projectId, actor: OWNER, summary: `Владелец поправил память ${a.alias}` }); return c.json({ ok: true }); });

  // the owner's keys: names come out, values only go in
  app.get('/api/secrets', (c) => c.json({ names: team.secrets?.names() ?? [], file: !!team.secrets }));
  app.put('/api/secrets/:name', async (c) => {
    if (!team.secrets) throw new TeamError('хранилище ключей не подключено');
    const b = z.object({ value: z.string() }).parse(await c.req.json());
    team.secrets.set(c.req.param('name'), b.value);
    team.emit({ type: 'secret.set', actor: OWNER, summary: `Ключ ${c.req.param('name')} сохранён`, payload: { name: c.req.param('name') } });
    return c.json({ ok: true });
  });
  app.delete('/api/secrets/:name', (c) => {
    if (!team.secrets) throw new TeamError('хранилище ключей не подключено');
    if (!team.secrets.remove(c.req.param('name'))) throw new TeamError('такого ключа нет', 404);
    team.emit({ type: 'secret.removed', actor: OWNER, summary: `Ключ ${c.req.param('name')} удалён`, payload: { name: c.req.param('name') } });
    return c.json({ ok: true });
  });
  app.post('/api/knowledge/learn', async (c) => { const r = await team.knowledge.learn(); return c.json({ read: r.read, added: r.added.length }); });
  app.post('/api/knowledge/:id/revert', async (c) => { const b = z.object({ reason: z.string() }).parse(await c.req.json()); return c.json(team.knowledge.revert(c.req.param('id'), b.reason)); });
  app.post('/api/knowledge/:id/restore', (c) => c.json(team.knowledge.restore(c.req.param('id'))));
  app.get('/api/setup/export', (c) => c.json(team.knowledge.exportSetup()));
  app.post('/api/setup/import', async (c) => c.json(team.knowledge.importSetup(await c.req.json() as Setup)));
  app.post('/api/gaps/:id/close', async (c) => { const b = z.object({ note: z.string().optional() }).parse(await c.req.json().catch(() => ({}))); return c.json(team.closeGap(c.req.param('id'), b.note)); });
  app.put('/api/memory', async (c) => { const b = z.object({ memory: z.string() }).parse(await c.req.json()); team.setGlobalMemory(b.memory); return c.json({ ok: true }); });
  app.post('/api/roles', async (c) => {
    const b = roleBody.extend({ name: z.string().regex(/^[a-z][a-z0-9_]{1,30}$/, 'латинские строчные буквы, цифры и «_»'), title: z.string().trim().min(1), prompt: z.string().trim().min(1) }).parse(await c.req.json());
    if (team.db.one<Role>('roles', 'name = ?', b.name)) throw new TeamError(`роль ${b.name} уже есть`);
    if (/\.md$/.test(b.prompt)) throw new TeamError('текст роли не может заканчиваться на «.md»');
    const r: Role = { id: newId('role'), name: b.name, title: b.title, responsibilities: b.responsibilities ?? '', prompt: b.prompt, tools: b.tools ?? [], model: null, memory: '', canDecide: b.canDecide ?? [], mcp: b.mcp ?? [] };
    team.db.insert('roles', r);
    team.emit({ type: 'role.created', actor: OWNER, summary: `Роль «${r.title}»${r.mcp.length ? `, внешние инструменты: ${r.mcp.map((m) => m.name).join(', ')}` : ''}`, payload: { roleId: r.id } });
    return c.json(r, 201);
  });
  app.patch('/api/roles/:id', async (c) => {
    const b = roleBody.extend({ memory: z.string().optional(), prompt: z.string().trim().min(1).optional(), resetPrompt: z.boolean().optional() }).parse(await c.req.json());
    const r = team.role(c.req.param('id'));
    const builtin = builtinPrompt(r.name);
    if (b.resetPrompt && !builtin) throw new TeamError('у этой роли нет встроенного текста');
    // a text that ends in «.md» would be read as a file name
    if (b.prompt && /\.md$/.test(b.prompt)) throw new TeamError('текст роли не может заканчиваться на «.md»');
    const patch = { ...(b.memory !== undefined ? { memory: b.memory } : {}), ...(b.responsibilities !== undefined ? { responsibilities: b.responsibilities } : {}), ...(b.resetPrompt ? { prompt: builtin! } : b.prompt ? { prompt: b.prompt } : {}),
      ...(b.title !== undefined ? { title: b.title } : {}), ...(b.tools !== undefined ? { tools: b.tools } : {}), ...(b.canDecide !== undefined ? { canDecide: b.canDecide } : {}), ...(b.mcp !== undefined ? { mcp: b.mcp } : {}) };
    if (Object.keys(patch).length) { team.db.update('roles', r.id, patch); team.emit({ type: b.memory !== undefined && Object.keys(patch).length === 1 ? 'memory.edited' : 'role.updated', actor: OWNER, summary: `Владелец изменил роль «${r.title}»: ${Object.keys(patch).map((k) => ({ memory: 'память', prompt: b.resetPrompt ? 'текст роли возвращён к встроенному' : 'текст роли', responsibilities: 'обязанности', title: 'название', tools: 'инструменты', canDecide: 'что может решать', mcp: 'внешние инструменты' })[k]).join(', ')}` }); }
    return c.json(team.role(r.id));
  });

  // ------------------------------------------------------------------ tasks
  app.post('/api/tasks', async (c) => {
    const b = z.object({ projectId: z.string(), title: z.string().min(1), description: z.string().optional(), parentId: z.string().nullable().optional(), dependsOn: z.array(z.string()).optional(), assigneeId: z.string().nullable().optional(), externalKey: z.string().nullable().optional(), priority: z.number().int().optional(), goalId: z.string().nullable().optional() }).parse(await c.req.json());
    return c.json(team.createTask(b, OWNER), 201);
  });
  app.patch('/api/tasks/:id', async (c) => {
    const b = z.object({ status: z.enum(TASK_STATUSES).optional(), note: z.string().optional(), assigneeId: z.string().nullable().optional(), takeOver: z.boolean().optional(), priority: z.number().int().optional(), title: z.string().optional(), description: z.string().optional(), goalId: z.string().nullable().optional(), pausedReason: z.string().nullable().optional() }).parse(await c.req.json());
    const t = team.task(c.req.param('id'));
    if (b.takeOver) team.takeOver(t.id);
    if (b.priority !== undefined || b.title !== undefined || b.description !== undefined || b.goalId !== undefined) team.updateTask(t.id, { priority: b.priority, title: b.title, description: b.description, ...(b.goalId !== undefined ? { goalId: b.goalId || null } : {}) }, OWNER);
    if (b.pausedReason !== undefined) team.setPause(t.id, b.pausedReason, OWNER);
    if (b.assigneeId) team.assignTask(t.id, b.assigneeId, OWNER);
    if (b.status === 'obsolete') team.markObsolete(t.id, b.note ?? 'решение владельца', OWNER);
    else if (b.status) team.setTaskStatus(t.id, b.status, OWNER, b.note);
    const what = [b.takeOver ? 'забрал себе' : '', b.status ? `статус: ${b.status}` : '', b.assigneeId ? 'исполнитель' : '', b.priority !== undefined ? 'приоритет' : '', b.title !== undefined || b.description !== undefined ? 'постановка' : '', b.goalId !== undefined ? (b.goalId ? `цель: ${team.goals.get(b.goalId).title}` : 'отвязал от цели') : '', b.pausedReason !== undefined ? (b.pausedReason?.trim() ? `пауза: ${b.pausedReason.trim()}` : 'снял паузу') : ''].filter(Boolean);
    if (what.length) team.tellPm(t.projectId, 'owner_change', { what: `задачу ${t.id} «${t.title}» (${what.join(', ')})` }, `own:${t.id}`);
    return c.json(team.task(t.id));
  });

  // ------------------------------------------------------------------ goals
  const goalBody = z.object({ title: z.string().min(1), doneCriterion: z.string().optional(), dueDate: z.string().nullable().optional() });
  app.get('/api/goals', (c) => { const projectId = c.req.query('project') ?? ''; team.project(projectId); const counts = team.goals.summaries(projectId); return c.json({ goals: team.goals.list(projectId).map((g) => ({ ...g, counts: counts.get(g.id) })) }); });
  app.get('/api/goals/:id/widget', (c) => c.json(team.goals.widget(c.req.param('id'))));
  app.post('/api/goals', async (c) => {
    const b = goalBody.extend({ projectId: z.string() }).parse(await c.req.json());
    const g = team.goals.create(b, OWNER);
    team.tellPm(g.projectId, 'owner_change', { what: `цель ${g.id} «${g.title}» (новая)` }, `goal:${g.id}`);
    return c.json(g, 201);
  });
  app.patch('/api/goals/:id', async (c) => {
    const b = goalBody.partial().extend({ status: z.enum(['active', 'achieved', 'dropped']).optional() }).parse(await c.req.json());
    const g = team.goals.update(c.req.param('id'), b, OWNER);
    team.tellPm(g.projectId, 'owner_change', { what: `цель ${g.id} «${g.title}» (${Object.keys(b).join(', ')})` }, `goal:${g.id}`);
    return c.json(g);
  });

  app.post('/api/tasks/:id/land', async (c) => c.json(await team.exec.land(c.req.param('id'), OWNER)));

  // ------------------------------------------------------------------ decisions
  app.post('/api/decisions/:id/classify', async (c) => c.json(team.decisions.classify(c.req.param('id'), z.object({ pivotal: z.boolean(), decider, klass: klass.optional(), note: z.string().optional(), chosen: z.string().optional(), comment: z.string().optional() }).parse(await c.req.json()))));
  app.post('/api/decisions/:id/override', async (c) => { const b = z.object({ chosen: z.string(), comment: z.string().optional() }).parse(await c.req.json()); return c.json(team.decisions.override(c.req.param('id'), b.chosen, b.comment)); });
  app.post('/api/decisions/:id/review', async (c) => { const b = z.object({ ok: z.boolean(), note: z.string().optional() }).parse(await c.req.json()); return c.json(team.decisions.review(c.req.param('id'), b.ok, b.note)); });
  app.post('/api/decisions/:id/cancel', async (c) => { const b = z.object({ reason: z.string().optional() }).parse(await c.req.json().catch(() => ({}))); return c.json(team.decisions.cancel(c.req.param('id'), OWNER, b.reason)); });
  app.post('/api/autonomy', async (c) => { const b = z.object({ roleId: z.string(), klass, level: z.number().int().min(1).max(3).nullable(), projectId: z.string().nullable().optional() }).parse(await c.req.json()); team.decisions.setLevel(b.roleId, b.klass, b.level, b.projectId ?? null); return c.json({ ok: true }); });

  // ------------------------------------------------------------------ gateway
  app.post('/api/messages/:id/approve', async (c) => { const b = z.object({ text: z.string().optional(), lesson: z.object({ scope, text: z.string().optional() }).optional() }).parse(await c.req.json().catch(() => ({}))); return c.json(await team.gateway.approve(c.req.param('id'), b)); });
  app.post('/api/messages/:id/reject', async (c) => { const b = z.object({ reason: z.string().min(1), lessonScope: scope.optional() }).parse(await c.req.json()); return c.json(team.gateway.reject(c.req.param('id'), b.reason, b.lessonScope)); });
  app.post('/api/reports/:id/settle', (c) => { team.settleReport(Number(c.req.param('id')), OWNER); return c.json({ ok: true }); });
  app.post('/api/people/:id/decide', async (c) => { const b = z.object({ approve: z.boolean() }).parse(await c.req.json()); return c.json(team.decidePerson(c.req.param('id'), b.approve, (p) => createPersona(team, { name: p.name, title: p.title, expertise: p.expertise, channel: p.address ? 'slack' : 'mock', address: p.address, notes: `Предложил агент ${team.agent(p.agentId).alias} (${team.project(p.projectId).name}). Зачем: ${p.why}. Источник: ${p.source}` }))); });
  app.post('/api/contacts', async (c) => { const b = z.object({ agentId: z.string(), personaId: z.string(), status: z.enum(['approved', 'denied']) }).parse(await c.req.json()); team.gateway.setContact(b.agentId, b.personaId, b.status); return c.json({ ok: true }); });
  app.post('/api/lessons', async (c) => c.json(team.gateway.addLesson(z.object({ scope, scopeId: z.string().nullable().optional(), text: z.string().min(1) }).parse(await c.req.json())), 201));
  app.patch('/api/lessons/:id', async (c) => { team.gateway.updateLesson(c.req.param('id'), z.object({ text: z.string().min(1).optional(), active: z.boolean().optional() }).parse(await c.req.json())); return c.json({ ok: true }); });
  app.post('/api/approval-rules', async (c) => { const b = z.object({ kind: z.enum(['decision_package', 'question', 'status', 'qa_handoff', 'tracker', 'tracker_status', 'read', 'review_mark', 'review_request', 'thread_reply']), personaId: z.string().default('*'), requireApproval: z.boolean() }).parse(await c.req.json()); team.gateway.setApprovalRule(b.kind, b.personaId, b.requireApproval); return c.json({ ok: true }); });

  // ------------------------------------------------------------------ executor
  // ------------------------------------------------------------------ assignments by the clock
  const scheduleBody = z.object({ agentId: z.string(), title: z.string().min(1), text: z.string().min(1), at: z.string().nullable().optional(), days: z.array(z.number().int()).nullable().optional(), everyMinutes: z.number().int().nullable().optional(), minMinutes: z.number().int().min(1).nullable().optional(), hours: z.string().nullable().optional() });
  app.get('/api/schedules', (c) => c.json({ schedules: team.schedules.list(c.req.query('project') || undefined) }));
  app.post('/api/schedules', async (c) => c.json(team.schedules.create(scheduleBody.parse(await c.req.json())), 201));
  app.patch('/api/schedules/:id', async (c) => c.json(team.schedules.update(c.req.param('id'), scheduleBody.omit({ agentId: true }).partial().extend({ enabled: z.boolean().optional() }).parse(await c.req.json()))));
  app.delete('/api/schedules/:id', (c) => { team.schedules.remove(c.req.param('id')); return c.json({ ok: true }); });

  app.post('/api/sync', async (c) => { await team.exec.sync(); return c.json({ ok: true }); });

  // ------------------------------------------------------------------ the simulated outside world (mock channel and tracker)
  app.post('/api/sim/reply', async (c) => { const b = z.object({ messageId: z.string(), text: z.string().min(1) }).parse(await c.req.json()); return c.json(team.gateway.receive({ replyTo: b.messageId, text: b.text })); });
  app.post('/api/sim/tracker', async (c) => {
    const b = z.object({ key: z.string().regex(/^[A-Z][A-Z0-9]*-\d+$/), title: z.string().min(1), description: z.string().optional(), projectId: z.string().optional() }).parse(await c.req.json());
    if (!(team.gateway.tracker instanceof MockTracker)) throw new TeamError('подключён настоящий трекер: задачи заводятся в нём');
    const issue = team.gateway.tracker.create({ key: b.key, project: b.key.split('-')[0]!, title: b.title, description: b.description });
    if (b.projectId) { const pm = team.pm(b.projectId); team.emit({ type: 'tracker.issue', projectId: b.projectId, actor: { kind: 'system' }, summary: `В трекере появилась задача ${b.key}: ${b.title}`, payload: { key: b.key } }); if (pm) team.wake(pm.id, 'external_issue', { key: b.key }); }
    return c.json(issue, 201);
  });

  // ------------------------------------------------------------------ static UI
  app.get('/*', (c) => {
    const rel = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
    const file = path.join(UI_DIR, path.normalize(rel));
    const target = file.startsWith(UI_DIR) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(UI_DIR, 'index.html');
    if (!fs.existsSync(target)) return c.text('UI is not built', 404);
    return c.body(fs.readFileSync(target), 200, { 'content-type': MIME[path.extname(target)] ?? 'application/octet-stream', 'cache-control': 'no-cache' });
  });

  return app;
}
