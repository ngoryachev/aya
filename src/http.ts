import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { Hono, type Context } from 'hono';
import { compress } from 'hono/compress';
import { getCookie, setCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import { z } from 'zod';
import { CLASS_TITLES, DECISION_CLASSES, TASK_STATUSES, type Agent, type AgentRun, type Message, type Package, type Project, type Role, type WatchSource } from './types.js';
import { OWNER, TeamError, type Team } from './team.js';
import { newId, now } from './db.js';
import { MockTracker } from './gateway.js';
import { builtinPrompt, createPersona, createProject, personaFromProposal } from './seed.js';
import { REVERT_REASONS, type Setup } from './knowledge.js';
import { REASON_TITLES, rolePromptText, type Runtime } from './runtime.js';
import { TOOLS, WEB_TOOLS } from './tools.js';
import { Changes, DEPS, Idempotency } from './changes.js';
import { consoleApi } from './console-api.js';
import { watchSourcesSchema } from './watch.js';
import { eventsWithArchive } from './archive.js';
import { COOKIE_DAYS, checkPass, ensureToken } from './login-pass.js';
import { CLASSES } from './guard/axes.js';
import { memorySettings, setMemorySettings } from './memory/settings.js';
import { localDay } from './pauses.js';
import type { MemoryScope } from './types.js';

/** A day as the console sends it; whether it is a real one, and not past, is checked by Pauses. */
const reviewDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'дата: ГГГГ-ММ-ДД');

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
/** The libraries the console runs on, served from node_modules as they are: no build step. */
const need = createRequire(import.meta.url);
/** The folder of an installed package: up from its main file to the package.json that names it (not every package exports its package.json). */
const pkgDir = (name: string) => {
  for (let d = path.dirname(need.resolve(name)); d !== path.dirname(d); d = path.dirname(d)) {
    const f = path.join(d, 'package.json');
    if (fs.existsSync(f) && (JSON.parse(fs.readFileSync(f, 'utf8')) as { name?: string }).name === name) return d;
  }
  throw new Error(`package ${name} is not installed`);
};
const pkgVersion = (name: string) => (JSON.parse(fs.readFileSync(path.join(pkgDir(name), 'package.json'), 'utf8')) as { version: string }).version;
const VENDOR: Record<string, () => string> = {
  'preact.mjs': () => path.join(pkgDir('preact'), 'dist', 'preact.mjs'),
  'hooks.mjs': () => path.join(pkgDir('preact'), 'hooks', 'dist', 'hooks.mjs'),
  'htm.mjs': () => path.join(pkgDir('htm'), 'dist', 'htm.module.js'),
};
/** Changes when a library is updated: the address of a library file is cached for a year. */
export const VENDOR_VERSION = (() => { try { return `${pkgVersion('preact')}-${pkgVersion('htm')}`; } catch { return '0'; } })();
/** Files of the console with their hash, read once per change of the file on disk. */
const files = new Map<string, { mtime: number; body: Buffer; etag: string }>();
function staticFile(file: string): { body: Buffer; etag: string } {
  const st = fs.statSync(file); const hit = files.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit;
  let body = fs.readFileSync(file);
  if (path.basename(file) === 'index.html') body = Buffer.from(body.toString('utf8').replaceAll('__VENDOR__', VENDOR_VERSION));
  const entry = { mtime: st.mtimeMs, body, etag: `"${crypto.createHash('sha1').update(body).digest('base64url')}"` };
  files.set(file, entry);
  return entry;
}
const matches = (header: string | undefined, etag: string) => !!header && header.split(',').map((x) => x.trim().replace(/^W\//, '')).includes(etag.replace(/^W\//, ''));

const klass = z.enum(DECISION_CLASSES);
const decider = z.object({ kind: z.enum(['self', 'agent', 'persona', 'owner']), id: z.string().nullable().optional() });
const scope = z.enum(['all', 'role', 'persona']);
/** A bot of a project: the name of the variable that holds its token, and the one chat it listens to. */
const projectTelegram = z.object({ tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'имя ключа, вида OWN_BOT_TOKEN'), chatId: z.string().regex(/^-?\d+$/, 'числовой идентификатор чата') });
/** An outside tool server of a role. `team` is the name of aya's own server and cannot be taken. */
const roleMcp = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,30}$/, 'латинские строчные буквы, цифры, «-» и «_»').refine((n) => n !== 'team', 'имя team занято инструментами команды'),
  command: z.string().trim().min(1).optional(), args: z.array(z.string()).optional(), env: z.record(z.string(), z.string()).optional(),
  url: z.string().url().refine((u) => u.startsWith('https://') || /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(u), 'только https или локальный адрес').optional(),
  headers: z.record(z.string(), z.string()).optional(),
  tools: z.array(z.string().regex(/^[\w-]+$/)).min(1, 'перечисли инструменты, которые роли можно вызывать'),
}).refine((m) => !!m.command !== !!m.url, 'нужна либо команда (локальный сервер), либо url (удалённый)')
  .transform((m) => (m.url ? { name: m.name, url: m.url, headers: m.headers ?? {}, tools: m.tools } : { name: m.name, command: m.command, args: m.args ?? [], env: m.env ?? {}, tools: m.tools }));
/** What the owner may set on a role besides its memory and text. */
/** Outside tool servers given to one agent: the same shape as a role's. */
const agentMcp = z.array(roleMcp).refine((l) => new Set(l.map((m) => m.name)).size === l.length, 'имена серверов повторяются');
const roleBody = z.object({
  title: z.string().trim().min(1).optional(), responsibilities: z.string().optional(),
  tools: z.array(z.string()).refine((t) => t.every((n) => WEB_TOOLS.includes(n) || TOOLS.some((x) => x.name === n)), 'неизвестный инструмент команды').optional(),
  canDecide: z.array(z.enum(DECISION_CLASSES)).optional(),
  mcp: z.array(roleMcp).refine((l) => new Set(l.map((m) => m.name)).size === l.length, 'имена серверов повторяются').optional(),
});
const personaBody = z.object({
  name: z.string().min(1), title: z.string().optional(), expertise: z.string().optional(), channel: z.string().optional(), address: z.string().optional(), timezone: z.string().nullable().optional(),
  responseHours: z.number().positive().optional(), contactLimitPerWeek: z.number().int().positive().nullable().optional(), classesRequired: z.array(klass).optional(), classesAdvisory: z.array(klass).optional(),
  substituteOn: z.boolean().optional(), substituteClasses: z.array(klass).optional(), handoff: z.boolean().optional(), notes: z.string().optional(),
});

/** What a read brought back is raw Slack output, often tens of thousands of characters: the console shows its beginning, the full text stays with the agent. */
const CLIP = 4000;
/** The read result keeps its beginning; `length` is how long the whole text is, wherever it is kept. */
const clipText = (t: string | null, length = t?.length ?? 0) => (t && length > CLIP ? `${t.slice(0, CLIP)}\n\n[в консоли показано начало: ${CLIP} из ${length} знаков]` : t);
const clipRead = (msg: Message, lengths: Map<string, number>): Message => {
  // `/api/state` keeps its shape: the mark of a kept-apart text is the console's business, not its readers'
  const { truncated, ...m } = msg;
  const full = truncated ? lengths.get(m.id) : undefined;
  const x = m.kind === 'read' && m.direction === 'in' ? { ...m, draftText: clipText(m.draftText, full ?? m.draftText.length) ?? '', finalText: clipText(m.finalText, full ?? m.finalText?.length) } : m;
  // a message gone or come unchanged carries its text twice: the console shows the final one
  return (x.status === 'sent' || x.status === 'received') && x.finalText && x.finalText === x.draftText ? { ...x, draftText: '' } : x;
};

function safeEq(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }

export { ensureToken };

export interface HttpOptions {
  /** How often the changes are sent to the console, in ms. */
  changesMs?: number;
}

export function createHttpApp(team: Team, runtime: Runtime, opts: HttpOptions = {}) {
  const token = ensureToken(team);
  const app = new Hono();
  const { db } = team;
  const api = consoleApi(team, runtime);
  const changes = new Changes(team, opts.changesMs ?? 250);
  const idem = new Idempotency();

  app.onError((err, c) => {
    if (err instanceof TeamError) return c.json({ error: err.message }, err.status as 400);
    if (err instanceof z.ZodError) return c.json({ error: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') }, 400);
    console.error(`[http] ${c.req.method} ${c.req.path}:`, err);
    return c.json({ error: err.message }, 500);
  });

  // ?t=<token>, or ?p=<pass> from a link in a notification, sets the cookie once; after that the cookie or a Bearer
  // header is accepted. Each page the browser opens with the cookie moves its end on, so it does not run out in use.
  const remember = (c: Context) => setCookie(c, 'aya_token', token, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * COOKIE_DAYS });
  app.use('*', async (c, next) => {
    const t = c.req.query('t'); const p = c.req.query('p');
    if (t || p) {
      if (t && !safeEq(t, token)) return c.text('bad token', 401);
      const u = new URL(c.req.url); u.searchParams.delete('t'); u.searchParams.delete('p');
      // a pass that ran out lets nothing in, and the page says how to come in
      if (t || checkPass(token, p!)) remember(c);
      return c.redirect(u.pathname + (u.search || ''));
    }
    if (!c.req.path.startsWith('/api/') && !/\.\w+$/.test(c.req.path)) { const cookie = getCookie(c, 'aya_token'); if (cookie && safeEq(cookie, token)) remember(c); }
    await next();
  });
  // answers and files go out compressed; the event stream goes out as it is written, frame by frame
  const gzip = compress();
  app.use('*', async (c, next) => (c.req.path === '/api/events' ? next() : gzip(c, next)));
  app.use('/api/*', async (c, next) => {
    if (c.req.path === '/api/health') return next();
    const auth = c.req.header('authorization'); const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : undefined; const cookie = getCookie(c, 'aya_token');
    if ((bearer && safeEq(bearer, token)) || (cookie && safeEq(cookie, token))) return next();
    return c.json({ error: 'unauthorized' }, 401);
  });
  // an action sent again with the same request id (the answer was lost on the way) gets the first answer and is not done twice
  app.use('/api/*', async (c, next) => {
    const rid = c.req.header('x-request-id');
    if (c.req.method === 'GET' || c.req.method === 'HEAD' || !rid) return next();
    const key = `${c.req.method} ${c.req.path} ${rid}`;
    const replay = (r: { status: number; contentType: string | null; body: ArrayBuffer }) => new Response(r.body.byteLength ? r.body : null, { status: r.status, headers: { ...(r.contentType ? { 'content-type': r.contentType } : {}), 'x-request-id': rid, 'x-replayed': '1' } });
    const slot = idem.enter(key);
    if ('wait' in slot) {
      const seen = await slot.wait;
      if (seen) { c.res = replay(seen); return; }
      return c.json({ error: 'предыдущая попытка этого действия не удалась на сервере: повтори' }, 503);
    }
    try {
      await next();
      slot.finish({ status: c.res.status, contentType: c.res.headers.get('content-type'), body: await c.res.clone().arrayBuffer() });
    } catch (e) { slot.finish(null); throw e; }
    c.res.headers.set('x-request-id', rid);
  });

  app.get('/api/health', (c) => c.json({ ok: true, name: 'aya' }));

  /**
   * A read of the console with an ETag made of the process's epoch and the writes to the tables it is built from:
   * nothing written there since the client's copy, and it gets 304 without the answer being built.
   */
  const read = (deps: readonly string[], build: (c: Context) => unknown, extra?: () => string) => (c: Context) => {
    const etag = `W/"${db.epoch}.${db.rev(deps)}${extra ? `.${extra()}` : ''}"`;
    const headers = { ETag: etag, 'Cache-Control': 'no-cache' };
    if (matches(c.req.header('if-none-match'), etag)) return c.body(null, 304, headers);
    return c.json(build(c), 200, headers);
  };
  const q = (c: Context, name: string) => c.req.query(name) || undefined;

  // ------------------------------------------------------------------ what each page of the console reads
  app.get('/api/meta', read(DEPS.meta, (c) => api.meta(q(c, 'project'))));
  app.get('/api/summary', read(DEPS.summary, (c) => api.summary(q(c, 'project'))));
  app.get('/api/tasks', read(DEPS.tasks, (c) => api.tasks(q(c, 'project'))));
  app.get('/api/tasks/:id', read(DEPS.tasks, (c) => api.task(c.req.param('id')!)));
  app.get('/api/checkpoints/:id', read(DEPS.checkpoints, (c) => team.exec.checkpoint(c.req.param('id')!)));
  app.get('/api/decisions', read(DEPS.decisions, (c) => api.decisions(q(c, 'project'), q(c, 'section') ?? 'open', q(c, 'cursor'), q(c, 'limit'))));
  app.get('/api/decisions/:id', read(DEPS.decisions, (c) => api.decision(c.req.param('id')!)));
  app.get('/api/messages', read(DEPS.messages, (c) => api.messages(q(c, 'project'), q(c, 'section') ?? 'pending', q(c, 'cursor'), q(c, 'limit'))));
  app.get('/api/messages/stats', read(DEPS.messages, (c) => api.messageStats(q(c, 'project'))));
  app.get('/api/messages/:id', read(DEPS.messages, (c) => api.message(c.req.param('id')!)));
  // the whole text of a read, as it came back: the one place the console gets more than its beginning
  app.get('/api/messages/:id/full', (c) => c.text(team.gateway.readText(c.req.param('id'))));
  app.get('/api/threads/:id', read(DEPS.messages, (c) => api.thread(q(c, 'project'), c.req.param('id')!)));
  app.get('/api/inbox', read(DEPS.inbox, (c) => api.inbox(q(c, 'project'))));
  app.get('/api/assignments/list', read(DEPS.assignments, (c) => api.assignments(q(c, 'project'), q(c, 'cursor'), q(c, 'limit'))));
  app.get('/api/assignments/:id', read(DEPS.assignments, (c) => api.assignment(c.req.param('id')!)));
  app.get('/api/agents', read(DEPS.agents, (c) => api.agents(q(c, 'project'))));
  app.get('/api/agents/:id/memory', read(DEPS.memory, (c) => api.agentMemory(c.req.param('id')!)));
  app.get('/api/memory/project', read(DEPS.memory, (c) => api.projectMemory(q(c, 'project'))));
  app.get('/api/memory/global', read(DEPS.memory, () => api.globalMemory()));
  app.get('/api/roles/:id/text', read(DEPS.memory, (c) => api.roleText(c.req.param('id')!)));
  app.get('/api/lessons', read(DEPS.lessons, () => api.lessons()));
  app.get('/api/autonomy', read(DEPS.autonomy, (c) => api.autonomy(q(c, 'project'))));
  app.get('/api/knowledge', read(DEPS.knowledge, () => api.knowledge()));
  app.get('/api/world', read(DEPS.world, (c) => api.world(q(c, 'project'))));
  app.get('/api/packages', read(DEPS.packages, (c) => api.packages(q(c, 'project'))));
  // compressed memory: a section's state, versions, the change log; the report over every section; the settings
  const memScope = (c: Context): MemoryScope => z.enum(['project', 'agent']).parse(c.req.param('scope'));
  app.get('/api/memory-report', read(DEPS.memoryReport, () => team.memory.report()));
  app.get('/api/memory/settings', read(DEPS.memoryReport, () => memorySettings(db)));
  app.get('/api/memory/:scope/:id', read(DEPS.memoryState, (c) => team.memory.state(memScope(c), c.req.param('id')!)));
  app.get('/api/memory/:scope/:id/versions', read(DEPS.memoryState, (c) => ({ versions: team.memory.versions(memScope(c), c.req.param('id')!) })));
  app.get('/api/memory/:scope/:id/versions/:vid', read(DEPS.memoryState, (c) => team.memory.versionOf(memScope(c), c.req.param('id')!, c.req.param('vid')!)));
  app.get('/api/memory/:scope/:id/changes', read(DEPS.memoryState, (c) => ({ changes: team.memory.changes(memScope(c), c.req.param('id')!) })));
  app.get('/api/guard', read(DEPS.guard, (c) => api.guardChecks(q(c, 'project'), q(c, 'class'), q(c, 'agent'), q(c, 'cursor'), q(c, 'limit'), { review: q(c, 'review') === '1', sample: q(c, 'sample') === '1' })));
  app.get('/api/guard/table', read(DEPS.guardTable, (c) => api.guardTable(q(c, 'project'))));
  // `due` and `today` change at midnight with nothing written: the day is part of the ETag
  app.get('/api/pauses', read(DEPS.pauses, (c) => api.pauses(q(c, 'project'), q(c, 'status')), () => localDay()));
  app.get('/api/guard/cards', read(DEPS.guardCards, (c) => api.guardCards(q(c, 'project'), q(c, 'status'))));

  // ------------------------------------------------------------------ everything the UI shows, in one read
  const pins = (): string[] => { try { return JSON.parse(db.setting('assignments.pinned') ?? '[]') as string[]; } catch { return []; } };
  app.post('/api/assignments/:id/pin', async (c) => {
    const b = z.object({ pinned: z.boolean() }).parse(await c.req.json()); const id = c.req.param('id');
    if (!db.query("SELECT id FROM wakeups WHERE id = ? AND reason = 'owner_note'", id).length) throw new TeamError('поручение не найдено', 404);
    db.setSetting('assignments.pinned', JSON.stringify(b.pinned ? [...new Set([...pins(), id])] : pins().filter((x) => x !== id)));
    return c.json({ ok: true, pinned: b.pinned });
  });
  /** The owner's assignments of every project in one list: what a page outside the console shows. */
  app.get('/api/assignments', (c) => c.json(api.exportAll()));
  app.get('/api/state', (c) => {
    // every project shows its repositories as the team sees them, the single one of an older project included
    const projects = db.all<Project>('projects', '1=1 ORDER BY created_at DESC').map((p) => ({ ...p, repos: team.repos(p) }));
    const projectId = c.req.query('project') || projects[0]?.id;
    // the console shows a role's text as the agents get it, and whether the owner has replaced the built-in one
    const roles = db.all<Role>('roles').map((r) => ({ ...r, promptText: rolePromptText(r), customPrompt: !r.prompt.endsWith('.md'), builtin: !!builtinPrompt(r.name) }));
    const base = { globalMemory: team.globalMemory(), knowledge: team.knowledge.list(), revertReasons: REVERT_REASONS, learning: team.knowledge.status(), projects, projectId: projectId ?? null, roles, personas: team.personas(), classes: CLASS_TITLES, taskStatuses: TASK_STATUSES, reasonTitles: REASON_TITLES, lessons: team.gateway.lessons(), approvalRules: team.gateway.approvalRules(), tracker: db.all('tracker_issues', '1=1 ORDER BY key'), nodes: db.all('nodes') };
    if (!projectId) return c.json(base);
    const agents = api.agentsOf(projectId);
    const all = team.tasks(projectId); const goalOf = team.goals.goalsOf(all);
    const tasks = all.map((t) => ({ ...t, dependsOn: team.deps(t.id), ready: team.isReady(t), goal: goalOf.get(t.id) ?? null }));
    // the goals with the counters of their widgets, from one read of the project
    const counts = team.goals.summaries(projectId);
    const goals = team.goals.list(projectId).map(({ layout: _, ...g }) => ({ ...g, counts: counts.get(g.id) }));
    const decisions = team.decisions.list(projectId).map((d) => ({ ...d, precedents: d.status === 'candidate' ? team.decisions.precedents(projectId, `${d.title} ${d.context}`, d.klass).filter((x) => x.decision.id !== d.id).map((x) => ({ id: x.decision.id, title: x.decision.title, chosen: x.decision.chosen, label: team.decisions.label(x.decision, x.decision.chosen ?? '') })) : [] }));
    // spend and the owner's actions are counted over the archive too: moving old rows there changes no number
    const metrics = api.metrics(projectId, decisions);
    const messages = team.gateway.messages(projectId); const lengths = team.gateway.readLengths(messages.filter((m) => m.truncated).map((m) => m.id));
    return c.json({
      ...base, agents, tasks, goals, decisions, metrics,
      messages: messages.map((m) => clipRead(m, lengths)), contacts: team.gateway.contacts().filter((x) => agents.some((a) => a.id === x.agentId)),
      // a closed checkpoint is shown by its summary only: its plan or diff is what made the page heavy
      checkpoints: team.exec.checkpoints(projectId).map((cp) => (cp.status === 'open' || cp.status === 'proposed' ? cp : { ...cp, payload: null, response: null })), packages: db.all<Package>('packages', 'project_id = ? ORDER BY created_at DESC', projectId),
      // what the owner asked the agents for, each with the answer of the turn that took it
      assignments: api.assignmentsOf(agents),
      schedules: team.schedules.list(projectId).map((s) => ({ ...s, when: team.schedules.describe(s), watch: team.schedules.watchInfo(s) })),
      autonomy: team.decisions.stats(projectId), autonomyLevels: db.query('SELECT role_id roleId, klass, level FROM autonomy'), projectAutonomy: projectId ? db.query('SELECT role_id roleId, klass, level FROM project_autonomy WHERE project_id = ?', projectId) : [], messageStats: team.gateway.stats(projectId),
    });
  });

  // the log; with archive=1 the archived part too, and `before` pages back from the oldest event shown
  app.get('/api/events/history', (c) => {
    const o = { since: Number(c.req.query('since') ?? 0), projectId: c.req.query('project') || undefined, taskId: c.req.query('task') || undefined, decisionId: c.req.query('decision') || undefined, limit: Number(c.req.query('limit') ?? 300) };
    if (c.req.query('archive') !== '1') return c.json({ events: team.events(o) });
    return c.json({ events: eventsWithArchive(db, { ...o, before: Number(c.req.query('before')) || undefined }) });
  });
  // `event`: the log as it is written; `changed`: what to read again, in batches; `hello`: where the stream starts
  app.get('/api/events', (c) => streamSSE(c, async (stream) => {
    let closed = false; const queue: { event: string; data: string }[] = []; let wake: (() => void) | null = null;
    stream.onAbort(() => { closed = true; wake?.(); });
    const off = team.onEvent((e) => { queue.push({ event: 'event', data: JSON.stringify(e) }); wake?.(); });
    const offChanges = changes.on((b) => { queue.push({ event: 'changed', data: JSON.stringify(b) }); wake?.(); });
    await stream.writeSSE({ event: 'hello', data: JSON.stringify(changes.hello()) });
    try {
      while (!closed) {
        if (!queue.length) { await Promise.race([new Promise<void>((r) => { wake = r; }), new Promise<void>((r) => setTimeout(r, 15_000))]); wake = null; if (!queue.length && !closed) { await stream.writeSSE({ event: 'ping', data: '' }); continue; } }
        while (queue.length && !closed) await stream.writeSSE(queue.shift()!);
      }
    } finally { off(); offChanges(); }
  }));


  // ------------------------------------------------------------------ projects, personas, agents
  app.post('/api/projects', async (c) => {
    const b = z.object({ name: z.string().min(1), goal: z.string(), repoPath: z.string().nullable().optional(), executor: z.string().optional(), pipeline: z.string().nullable().optional(), trackerProject: z.string().nullable().optional(), baseBranch: z.string().nullable().optional(), ghUser: z.string().nullable().optional(), budgetUsd: z.number().positive().nullable().optional(), mergeBy: z.enum(['owner', 'techlead']).optional(), isolated: z.boolean().optional(), team: z.array(z.object({ alias: z.string().trim().min(1), role: z.string().min(1), boss: z.string().optional() })).optional(), start: z.boolean().optional() }).parse(await c.req.json());
    if (b.repoPath && !fs.existsSync(b.repoPath)) throw new TeamError(`каталог ${b.repoPath} не найден`);
    return c.json(createProject(team, b), 201);
  });
  app.patch('/api/projects/:id', async (c) => {
    const b = z.object({ status: z.enum(['active', 'paused']).optional(), mergeBy: z.enum(['owner', 'techlead']).optional(), signature: z.enum(['full', 'role', 'none']).optional(), acceptance: z.enum(['people', 'executor']).optional(), mergeMethod: z.enum(['merge', 'squash', 'rebase']).optional(), reviewChannel: z.string().regex(/^[CG][A-Z0-9]{6,}$/, 'идентификатор канала Slack, вида C0AR331R3ED').nullable().optional(), writeChannels: z.string().regex(/^[CG][A-Z0-9]{6,}(\s*,\s*[CG][A-Z0-9]{6,})*$/, 'идентификаторы каналов Slack через запятую').nullable().optional(), integrationBranches: z.string().regex(/^[\w.:/-]+(\s*,\s*[\w.:/-]+)*$/, 'имена веток через запятую').nullable().optional(), reviewedBranches: z.string().regex(/^[\w.:/-]+(\s*,\s*[\w.:/-]+)*$/, 'ветки через запятую, можно с репозиторием: repo:branch').nullable().optional(), shellKeys: z.string().regex(/^[A-Z][A-Z0-9_]*(\s*,\s*[A-Z][A-Z0-9_]*)*$/, 'имена ключей через запятую').nullable().optional(), reviewers: z.string().regex(/^[UW][A-Z0-9]{6,}(\s*,\s*[UW][A-Z0-9]{6,})*$/, 'идентификаторы пользователей Slack через запятую').nullable().optional(), announceSince: z.string().datetime().nullable().optional(), repos: z.array(z.object({ name: z.string().min(1), path: z.string().min(1), baseBranch: z.string().nullable().optional() })).optional(), name: z.string().trim().min(1).optional(), goal: z.string().optional(), memory: z.string().optional(), repoPath: z.string().nullable().optional(), baseBranch: z.string().nullable().optional(), ghUser: z.string().nullable().optional(), budgetUsd: z.number().positive().nullable().optional(), pipeline: z.string().nullable().optional(), trackerProject: z.string().nullable().optional(), policy: z.object({ denyPatterns: z.array(z.string()), maxChars: z.number().int().positive(), allowCode: z.boolean() }).optional(), isolated: z.boolean().optional(), telegram: projectTelegram.nullable().optional(), watchOwnerSlack: z.boolean().optional() }).parse(await c.req.json());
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
    if (rest.memory !== undefined && rest.memory !== p.memory) team.memory.journalEdited('project', p.id, p.memory, rest.memory);
    if (Object.keys(rest).length) { team.db.update('projects', p.id, rest); team.emit({ type: 'project.updated', projectId: p.id, actor: OWNER, summary: `Проект изменён: ${Object.keys(rest).join(', ')}`, payload: rest }); const TELL: Record<string, string> = { name: 'название', goal: 'цель', memory: 'память проекта', repoPath: 'репозиторий', baseBranch: 'ветка проекта', trackerProject: 'область в трекере', mergeBy: 'кто сливает', integrationBranches: 'интеграционные ветки', reviewedBranches: 'ветки, куда сливают после одобрения ревьюера', acceptance: 'кто принимает работу', pipeline: 'пайплайн исполнителя' };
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
    const a = team.agent(c.req.param('id')); const b = z.object({ status: z.enum(['idle', 'paused']).optional(), alias: z.string().min(1).optional(), model: z.string().nullable().optional(), reportsTo: z.string().nullable().optional(), mcp: agentMcp.optional() }).parse(await c.req.json());
    const { status, ...rest } = b;
    if (Object.keys(rest).length) { team.db.update('agents', a.id, rest); team.emit({ type: 'agent.updated', projectId: a.projectId, actor: OWNER, summary: `${a.alias}: ${Object.keys(rest).join(', ')}`, payload: rest }); }
    if (status === 'paused') { team.setAgentStatus(a.id, 'paused'); runtime.interrupt(a.id); }
    if (status === 'idle' && a.status === 'paused') team.setAgentStatus(a.id, 'idle');
    return c.json(team.agent(a.id));
  });
  app.post('/api/agents', async (c) => {
    const b = z.object({ projectId: z.string(), alias: z.string().trim().min(1), role: z.string(), reportsTo: z.string().nullable().optional(), mcp: agentMcp.optional() }).parse(await c.req.json());
    const p = team.project(b.projectId); const role = team.db.one<Role>('roles', 'name = ?', b.role); if (!role) throw new TeamError(`роль ${b.role} не найдена`);
    if (team.agents(p.id).some((x) => x.alias === b.alias)) throw new TeamError(`в команде уже есть ${b.alias}`);
    if (b.reportsTo && team.agent(b.reportsTo).projectId !== p.id) throw new TeamError('начальник из другого проекта');
    const a: Agent = { id: newId('a'), alias: b.alias, roleId: role.id, projectId: p.id, nodeId: 'local', reportsTo: b.reportsTo ?? null, model: null, status: 'idle', sessionId: null, memory: '', createdAt: now(), mcp: b.mcp ?? [] };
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
  app.patch('/api/agents/:id/memory', async (c) => { const a = team.agent(c.req.param('id')); const b = z.object({ memory: z.string() }).parse(await c.req.json()); if (b.memory !== a.memory) team.memory.journalEdited('agent', a.id, a.memory, b.memory); team.db.update('agents', a.id, { memory: b.memory }); team.emit({ type: 'memory.edited', projectId: a.projectId, actor: OWNER, summary: `Владелец поправил память ${a.alias}` }); return c.json({ ok: true }); });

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
  app.patch('/api/knowledge/:id', async (c) => { const b = z.object({ text: z.string() }).parse(await c.req.json()); return c.json(team.knowledge.edit(c.req.param('id'), b.text)); });
  app.post('/api/knowledge/:id/restore', (c) => c.json(team.knowledge.restore(c.req.param('id'))));
  app.get('/api/setup/export', (c) => c.json(team.knowledge.exportSetup()));
  app.post('/api/setup/import', async (c) => c.json(team.knowledge.importSetup(await c.req.json() as Setup)));
  // the owner's assistant answers an agent about its escalation: not the owner's word, and the agent is told so
  app.post('/api/projects/:id/branches/close', async (c) => { const b = z.object({ repo: z.string().min(1), branch: z.string().min(1) }).parse(await c.req.json()); team.closeIntegrationBranch(c.req.param('id'), b.repo, b.branch, OWNER); return c.json({ closed: team.closedBranches(c.req.param('id')), integrationBranches: team.integrationBranches(c.req.param('id')) }); });
  app.post('/api/agents/:id/assistant', async (c) => { const b = z.object({ text: z.string().min(1) }).parse(await c.req.json()); return c.json({ wakeup: team.assistantNote(c.req.param('id'), b.text) }); });
  app.post('/api/gaps/:id/close', async (c) => { const b = z.object({ note: z.string().optional() }).parse(await c.req.json().catch(() => ({}))); return c.json(team.closeGap(c.req.param('id'), b.note)); });
  // ------------------------------------------------------------------ compressed memory: the owner's actions
  app.put('/api/memory/settings', async (c) => {
    const next = setMemorySettings(db, await c.req.json());
    team.emit({ type: 'memory.settings', actor: OWNER, summary: `Владелец изменил настройки сжатия памяти: режим ${next.mode}, сжатие в ${next.compressAt}`, payload: { ...next } });
    return c.json(next);
  });
  app.post('/api/memory/:scope/:id/compress', async (c) => {
    if (!team.memory.compressor) throw new TeamError('сжатие памяти не подключено', 409);
    return c.json(await team.memory.compressor.compressNow(memScope(c), c.req.param('id')));
  });
  app.post('/api/memory/:scope/:id/rules', async (c) => { const b = z.object({ text: z.string().trim().min(1).max(1000) }).parse(await c.req.json()); return c.json(team.memory.addRule(memScope(c), c.req.param('id'), b.text), 201); });
  app.post('/api/memory/:scope/:id/rules/review', async (c) => c.json(await team.memory.review(memScope(c), c.req.param('id'))));
  app.patch('/api/memory-rules/:id', async (c) => {
    const b = z.object({ text: z.string().trim().min(1).max(1000).optional(), status: z.literal('removed').optional() }).refine((x) => x.text !== undefined || x.status !== undefined, 'нужен text или status').parse(await c.req.json());
    return c.json(b.status === 'removed' ? team.memory.removeRule(c.req.param('id')) : team.memory.editRule(c.req.param('id'), b.text!));
  });
  app.post('/api/memory-rules/:id/conflict', async (c) => { const b = z.object({ accept: z.boolean() }).parse(await c.req.json()); return c.json(team.memory.answerConflict(c.req.param('id'), b.accept)); });
  app.post('/api/memory/:scope/:id/topics/:slug/pin', async (c) => { const b = z.object({ pin: z.enum(['body', 'index']).nullable() }).parse(await c.req.json()); return c.json(team.memory.pin(memScope(c), c.req.param('id'), c.req.param('slug'), b.pin)); });
  app.post('/api/memory/:scope/:id/versions/:vid/restore', (c) => c.json(team.memory.restoreVersion(memScope(c), c.req.param('id'), c.req.param('vid'))));
  app.post('/api/memory-changes/:id/restore', (c) => c.json(team.memory.restoreChange(c.req.param('id'))));
  app.post('/api/memory/:scope/:id/disputes/:slug/answer', async (c) => { const b = z.object({ choice: z.enum(['a', 'b', 'both']), note: z.string().max(1000).optional() }).parse(await c.req.json()); return c.json(team.memory.answerDispute(memScope(c), c.req.param('id'), c.req.param('slug'), b.choice, b.note ?? '')); });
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
    const b = z.object({ status: z.enum(TASK_STATUSES).optional(), note: z.string().optional(), assigneeId: z.string().nullable().optional(), takeOver: z.boolean().optional(), priority: z.number().int().optional(), title: z.string().optional(), description: z.string().optional(), goalId: z.string().nullable().optional(), pausedReason: z.string().nullable().optional(), pauseReviewOn: reviewDay.nullable().optional() }).parse(await c.req.json());
    const t = team.task(c.req.param('id'));
    if (b.takeOver) team.takeOver(t.id);
    if (b.priority !== undefined || b.title !== undefined || b.description !== undefined || b.goalId !== undefined) team.updateTask(t.id, { priority: b.priority, title: b.title, description: b.description, ...(b.goalId !== undefined ? { goalId: b.goalId || null } : {}) }, OWNER);
    // with a reason: the pause and its review date (none: +7 days, or the end of the ticket's active sprint when earlier);
    // a date alone moves the review of the task's own pause
    if (b.pausedReason !== undefined) await team.pauses.pauseTask(t.id, b.pausedReason, OWNER, b.pauseReviewOn ?? null);
    else if (b.pauseReviewOn) team.pauses.extendTask(t.id, b.pauseReviewOn, OWNER);
    if (b.assigneeId) team.assignTask(t.id, b.assigneeId, OWNER);
    if (b.status === 'obsolete') team.markObsolete(t.id, b.note ?? 'решение владельца', OWNER);
    else if (b.status) team.setTaskStatus(t.id, b.status, OWNER, b.note);
    const what = [b.takeOver ? 'забрал себе' : '', b.status ? `статус: ${b.status}` : '', b.assigneeId ? 'исполнитель' : '', b.priority !== undefined ? 'приоритет' : '', b.title !== undefined || b.description !== undefined ? 'постановка' : '', b.goalId !== undefined ? (b.goalId ? `цель: ${team.goals.get(b.goalId).title}` : 'отвязал от цели') : '', b.pausedReason !== undefined ? (b.pausedReason?.trim() ? `пауза: ${b.pausedReason.trim()}` : 'снял паузу') : b.pauseReviewOn ? `пересмотр паузы: ${b.pauseReviewOn}` : ''].filter(Boolean);
    if (what.length) team.tellPm(t.projectId, 'owner_change', { what: `задачу ${t.id} «${t.title}» (${what.join(', ')})` }, `own:${t.id}`);
    return c.json(team.task(t.id));
  });

  // ------------------------------------------------------------------ pauses
  // a pause of a tracker ticket in a project; the same ticket again changes the active pause in place
  app.post('/api/pauses', async (c) => {
    const b = z.object({ projectId: z.string().min(1), trackerKey: z.string().min(1).max(50), reason: z.string().trim().min(1).max(2000), reviewOn: reviewDay.nullable().optional() }).parse(await c.req.json());
    const r = await team.pauses.pauseTicket(b.projectId, b.trackerKey, b.reason, OWNER, b.reviewOn ?? null);
    if (r.changed) team.tellPm(r.pause.projectId, 'owner_change', { what: `тикет ${r.pause.trackerKey} на паузе: ${b.reason}` }, `pause:${r.pause.id}`);
    return c.json(team.pauses.view(r.pause), r.created ? 201 : 200);
  });
  // the time of the daily review of pauses, as the guard's digest: null returns it to 10:00
  app.post('/api/pauses/review-at', async (c) => { const b = z.object({ at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'время: ЧЧ:ММ').nullable() }).parse(await c.req.json()); team.pauseReview.setAt(b.at); return c.json({ ok: true, at: team.pauseReview.at() }); });
  app.post('/api/pauses/:id/lift', (c) => {
    const p = team.pauses.lift(c.req.param('id'), OWNER);
    team.tellPm(p.projectId, 'owner_change', { what: `${p.taskId ? `задачу ${p.taskId}` : `тикет ${p.trackerKey}`}: пауза снята` }, `pause:${p.id}`);
    return c.json(team.pauses.view(p));
  });
  app.post('/api/pauses/:id/extend', async (c) => {
    const b = z.object({ reviewOn: reviewDay }).parse(await c.req.json());
    return c.json(team.pauses.view(team.pauses.extend(c.req.param('id'), b.reviewOn, OWNER)));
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
  app.post('/api/decisions/:id/postpone', (c) => c.json(team.decisions.postpone(c.req.param('id'))));
  app.post('/api/decisions/:id/resume', (c) => c.json(team.decisions.resume(c.req.param('id'))));
  app.post('/api/decisions/:id/cancel', async (c) => { const b = z.object({ reason: z.string().optional() }).parse(await c.req.json().catch(() => ({}))); return c.json(team.decisions.cancel(c.req.param('id'), OWNER, b.reason)); });
  // ------------------------------------------------------------------ the guard's class table and hosts (limits are checked by the team: 400)
  app.post('/api/guard/levels', async (c) => { const b = z.object({ klass: z.enum(CLASSES), role: z.string().min(1), level: z.number().int().min(1).max(3).nullable(), projectId: z.string().nullable().optional() }).parse(await c.req.json()); team.guardTable.setLevel(b.klass, b.role, b.level, b.projectId ?? null); return c.json({ ok: true }); });
  app.post('/api/guard/allow-always', async (c) => { const b = z.object({ klass: z.enum(CLASSES), on: z.boolean() }).parse(await c.req.json()); team.guardTable.setAllowAlways(b.klass, b.on); return c.json({ ok: true }); });
  app.post('/api/guard/prod-hosts', async (c) => { const b = z.object({ id: z.string().nullable().optional(), projectId: z.string(), host: z.string().min(1).max(300), folders: z.array(z.string().max(500)).max(50).default([]), services: z.array(z.string().max(200)).max(50).default([]) }).parse(await c.req.json()); return c.json(team.guardHosts.setProdHost(b), b.id ? 200 : 201); });
  app.delete('/api/guard/prod-hosts/:id', (c) => { team.guardHosts.removeProdHost(c.req.param('id')); return c.json({ ok: true }); });
  app.post('/api/guard/listed-hosts', async (c) => { const b = z.object({ host: z.string().min(1).max(300), projectId: z.string().nullable().optional() }).parse(await c.req.json()); return c.json(team.guardHosts.addListed(b), 201); });
  app.delete('/api/guard/listed-hosts/:id', (c) => { team.guardHosts.removeListed(c.req.param('id')); return c.json({ ok: true }); });
  // a stopped command: the owner's answer (checked again on the server against what the card offers), the model's retelling, the digest's time
  app.post('/api/guard/cards/:id/press', async (c) => { const b = z.object({ action: z.enum(['once', 'task', 'reject', 'always']), comment: z.string().max(4000).nullable().optional() }).parse(await c.req.json()); return c.json(team.guardCards.view(team.guardCards.press(c.req.param('id'), b.action, b.comment ?? null))); });
  app.post('/api/guard/cards/:id/explain', async (c) => c.json(team.guardCards.view(await team.guardCards.explain(c.req.param('id')))));
  app.post('/api/guard/digest', async (c) => { const b = z.object({ at: z.string().nullable() }).parse(await c.req.json()); team.guardDigest.setAt(b.at); return c.json({ ok: true, at: team.guardDigest.at() }); });
  app.post('/api/guard/checks/:id/reviewed', async (c) => { const b = z.object({ reviewed: z.boolean().default(true) }).parse(await c.req.json().catch(() => ({}))); return c.json(team.guardTable.markReviewed(c.req.param('id'), b.reviewed)); });
  app.post('/api/autonomy', async (c) => { const b = z.object({ roleId: z.string(), klass, level: z.number().int().min(1).max(3).nullable(), projectId: z.string().nullable().optional() }).parse(await c.req.json()); team.decisions.setLevel(b.roleId, b.klass, b.level, b.projectId ?? null); return c.json({ ok: true }); });

  // ------------------------------------------------------------------ gateway
  app.post('/api/messages/:id/approve', async (c) => { const b = z.object({ text: z.string().optional(), lesson: z.object({ scope, text: z.string().optional() }).optional() }).parse(await c.req.json().catch(() => ({}))); return c.json(await team.gateway.approve(c.req.param('id'), b)); });
  app.post('/api/messages/:id/reject', async (c) => { const b = z.object({ reason: z.string().min(1), lessonScope: scope.optional() }).parse(await c.req.json()); return c.json(team.gateway.reject(c.req.param('id'), b.reason, b.lessonScope)); });
  app.post('/api/reports/:id/settle', (c) => { team.settleReport(Number(c.req.param('id')), OWNER); return c.json({ ok: true }); });
  app.post('/api/people/:id/decide', async (c) => { const b = z.object({ approve: z.boolean() }).parse(await c.req.json()); return c.json(team.decidePerson(c.req.param('id'), b.approve, (p) => personaFromProposal(team, p))); });
  app.post('/api/contacts', async (c) => { const b = z.object({ agentId: z.string(), personaId: z.string(), status: z.enum(['approved', 'denied']) }).parse(await c.req.json()); team.gateway.setContact(b.agentId, b.personaId, b.status); return c.json({ ok: true }); });
  app.post('/api/lessons', async (c) => c.json(team.gateway.addLesson(z.object({ scope, scopeId: z.string().nullable().optional(), text: z.string().min(1) }).parse(await c.req.json())), 201));
  app.patch('/api/lessons/:id', async (c) => { team.gateway.updateLesson(c.req.param('id'), z.object({ text: z.string().min(1).optional(), active: z.boolean().optional() }).parse(await c.req.json())); return c.json({ ok: true }); });
  app.post('/api/approval-rules', async (c) => { const b = z.object({ kind: z.enum(['decision_package', 'question', 'status', 'qa_handoff', 'tracker', 'tracker_status', 'read', 'review_mark', 'review_request', 'thread_reply', 'reaction']), personaId: z.string().default('*'), requireApproval: z.boolean() }).parse(await c.req.json()); team.gateway.setApprovalRule(b.kind, b.personaId, b.requireApproval); return c.json({ ok: true }); });

  // ------------------------------------------------------------------ executor
  // ------------------------------------------------------------------ assignments by the clock
  const scheduleBody = z.object({ agentId: z.string(), title: z.string().min(1), text: z.string().min(1), at: z.string().nullable().optional(), days: z.array(z.number().int()).nullable().optional(), everyMinutes: z.number().int().nullable().optional(), minMinutes: z.number().int().min(1).nullable().optional(), hours: z.string().nullable().optional(), sources: watchSourcesSchema.nullable().optional() });
  app.get('/api/schedules', read(DEPS.schedules, (c) => ({ schedules: team.schedules.list(c.req.query('project') || undefined).map((s) => ({ ...s, when: team.schedules.describe(s), watch: team.schedules.watchInfo(s) })) })));
  app.post('/api/schedules', async (c) => {
    const body = scheduleBody.parse(await c.req.json());
    // a watcher looks at its sources before it is stored: a source that cannot be read is an error here
    return c.json(body.sources?.length ? await team.schedules.createWatcher({ ...body, sources: body.sources as WatchSource[] }) : team.schedules.create({ ...body, sources: null }), 201);
  });
  app.patch('/api/schedules/:id', async (c) => {
    const { sources, ...patch } = scheduleBody.omit({ agentId: true }).partial().extend({ enabled: z.boolean().optional() }).parse(await c.req.json());
    // all or nothing: the timing and the sources are checked first, new sources are looked at before anything is stored,
    // and the timing is written last, when nothing can fail any more
    const id = c.req.param('id');
    if (Object.keys(patch).length) team.schedules.validateUpdate(id, patch);
    if (sources) team.schedules.checkSources(team.project(team.schedules.get(id).projectId), sources);
    if (sources !== undefined) await team.schedules.watch(id, (sources as WatchSource[] | null) ?? null);
    // new Slack sources that wait for the owner's yes keep the watcher off: it comes on by the approval, not by this patch
    const timing = sources !== undefined && patch.enabled === true && team.gateway.pendingWatch(id) ? (({ enabled: _, ...rest }) => rest)(patch) : patch;
    return c.json(Object.keys(timing).length ? team.schedules.update(id, timing) : team.schedules.get(id));
  });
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
  // the libraries: the address carries their version, so a browser keeps them for a year and never asks again
  app.get('/vendor/:file', (c) => {
    const where = VENDOR[c.req.param('file')]; if (!where) return c.text('not found', 404);
    const f = staticFile(where());
    if (matches(c.req.header('if-none-match'), f.etag)) return c.body(null, 304, { ETag: f.etag, 'Cache-Control': 'public, max-age=31536000, immutable' });
    return c.body(new Uint8Array(f.body), 200, { 'content-type': MIME['.mjs']!, ETag: f.etag, 'Cache-Control': 'public, max-age=31536000, immutable' });
  });
  // the console's own files are checked on every load and come again only when they changed
  app.get('/*', (c) => {
    const rel = c.req.path === '/' ? 'index.html' : c.req.path.replace(/^\/+/, '');
    const file = path.join(UI_DIR, path.normalize(rel));
    const target = file.startsWith(UI_DIR) && fs.existsSync(file) && fs.statSync(file).isFile() ? file : path.join(UI_DIR, 'index.html');
    if (!fs.existsSync(target)) return c.text('UI is not built', 404);
    const f = staticFile(target);
    const headers = { ETag: f.etag, 'Cache-Control': 'no-cache' };
    if (matches(c.req.header('if-none-match'), f.etag)) return c.body(null, 304, headers);
    return c.body(new Uint8Array(f.body), 200, { ...headers, 'content-type': MIME[path.extname(target)] ?? 'application/octet-stream' });
  });

  return app;
}
