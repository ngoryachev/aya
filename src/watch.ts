import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { TeamError, type Team } from './team.js';
import { maskSecrets } from './gateway.js';
import type { Project, Schedule, WatchSource, WidgetItem, WidgetTask } from './types.js';

/**
 * Watchers: a scheduled check done by aya's own code. Each source is read, brought to a compact snapshot (ids and
 * signatures, no message bodies) and compared with the snapshot of the previous look; what differs becomes lines an
 * agent can act on. The agent is woken only when there are such lines. I/O is injected, so tests use stubs.
 */

const KEY = /^[A-Z][A-Z0-9]*-\d+$/;
/** A snapshot of one source may not be bigger than this: a bigger one is an error, never cut silently. */
export const MAX_SNAPSHOT = 64 * 1024;
/** How much of the text found in one source goes to the agent in one wake. */
const MAX_DETAIL = 20_000;

export const watchSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('github'),
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, 'репозиторий GitHub задаётся как owner/name').describe('Репозиторий GitHub: owner/name'),
    prs: z.array(z.number().int().positive()).min(1).max(50).optional().describe('Номера PR, за которыми следить (и до закрытия, и после). Без них: все открытые PR репозитория'),
    author: z.string().regex(/^[A-Za-z0-9-]+(?:\[bot\])?$/, 'логин GitHub').optional().describe('Только PR этого автора (логин GitHub)'),
  }).strict(),
  z.object({
    kind: z.literal('tracker'),
    jql: z.string().min(3).max(1000).optional().describe('Запрос JQL. Без него и без keys: область проекта в трекере'),
    keys: z.array(z.string().regex(KEY, 'ключ задачи трекера, например APP-12')).min(1).max(100).optional().describe('Ключи задач трекера, за которыми следить'),
  }).strict(),
  z.object({
    kind: z.literal('slack'),
    channel: z.string().regex(/^[CDG][A-Z0-9]{6,}$/, 'id канала Slack: C…, G… или D…').describe('id канала Slack (C…)'),
    thread: z.string().regex(/^\d+\.\d+$/, 'метка первого сообщения треда, вида 1796133144.738129').optional().describe('Метка первого сообщения треда: следить только за ответами в нём'),
    from: z.string().regex(/^[UW][A-Z0-9]{6,}$/, 'id пользователя Slack: U…').optional().describe('Только сообщения этого человека (id пользователя Slack, U…)'),
  }).strict(),
  z.object({ kind: z.literal('goals') }).strict().describe('Доски активных целей проекта'),
]);
export const watchSourcesSchema = z.array(watchSourceSchema).min(1).max(10);

/** One source in its one written form: the same source written two ways is the same source. */
export function normalizeSource(s: WatchSource): WatchSource {
  switch (s.kind) {
    case 'github': return { kind: 'github', repo: s.repo.toLowerCase(), ...(s.prs?.length ? { prs: [...new Set(s.prs)].sort((a, b) => a - b) } : {}), ...(s.author ? { author: s.author.toLowerCase() } : {}) };
    case 'tracker': return { kind: 'tracker', ...(s.jql?.trim() ? { jql: s.jql.trim().replace(/\s+/g, ' ') } : {}), ...(s.keys?.length ? { keys: [...new Set(s.keys.map((k) => k.toUpperCase()))].sort() } : {}) };
    case 'slack': return { kind: 'slack', channel: s.channel, ...(s.thread ? { thread: s.thread } : {}), ...(s.from ? { from: s.from } : {}) };
    case 'goals': return { kind: 'goals' };
  }
}

/**
 * The stable key a source's snapshot is kept under: taken from what the source is, not from its place in the list, so
 * reordering the sources of a watcher changes nothing, and a source whose address changed is a new one.
 */
export function sourceKey(src: WatchSource): string {
  const s = normalizeSource(src);
  switch (s.kind) {
    case 'github': return `github:${s.repo}${s.prs ? `#${s.prs.join(',')}` : ''}${s.author ? `@${s.author}` : ''}`;
    case 'tracker': return `tracker:${s.keys ? s.keys.join(',') : s.jql ? `jql:${s.jql}` : 'project'}`;
    case 'slack': return `slack:${s.channel}${s.thread ? `:${s.thread}` : ''}${s.from ? `@${s.from}` : ''}`;
    case 'goals': return 'goals';
  }
}

/** A source as a person reads it. */
export function describeSource(s: WatchSource): string {
  switch (s.kind) {
    case 'github': return `GitHub ${s.repo}: ${s.prs ? `PR ${s.prs.map((n) => `#${n}`).join(', ')}` : 'открытые PR'}${s.author ? ` автора ${s.author}` : ''}`;
    case 'tracker': return `трекер: ${s.keys ? s.keys.join(', ') : s.jql ? `JQL «${s.jql}»` : 'область проекта'}`;
    case 'slack': return `Slack ${s.channel}${s.thread ? `, тред ${s.thread}` : ''}${s.from ? `, от ${s.from}` : ''}`;
    case 'goals': return 'доски целей проекта';
  }
}

/** What a watcher needs from the world. Replaced in tests. */
export interface WatchIo {
  /** A GraphQL query to GitHub under the project's account (null: the default one of `gh`); returns `data`. */
  gh(query: string, vars: Record<string, string | number>, ghUser: string | null): Promise<unknown>;
}

const run = promisify(execFile);
/** `gh api graphql` with the token of the project's account, the way the executor and the gateway take it. */
export const ghGraphql: WatchIo['gh'] = async (query, vars, ghUser) => {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (ghUser) {
    const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim();
    if (!token) throw new TeamError(`нет доступа к GitHub под аккаунтом ${ghUser}`);
    env.GH_TOKEN = token;
  }
  const args = ['api', 'graphql', '-f', `query=${query}`, ...Object.entries(vars).flatMap(([k, v]) => [typeof v === 'number' ? '-F' : '-f', `${k}=${v}`])];
  let stdout: string;
  try { stdout = (await run('gh', args, { timeout: 60_000, maxBuffer: 16 * 1024 * 1024, env })).stdout; } catch (e) {
    const err = e as { stderr?: string; message?: string };
    throw new Error(`gh: ${maskSecrets((err.stderr || err.message || String(e)).trim()).slice(0, 400)}`);
  }
  const r = JSON.parse(stdout) as { data?: unknown; errors?: { message?: string }[] };
  if (r.errors?.length) throw new Error(`GitHub: ${r.errors.map((x) => x.message).join('; ').slice(0, 400)}`);
  return r.data;
};

export interface PollCtx { team: Team; schedule: Pick<Schedule, 'id' | 'agentId' | 'projectId' | 'title'>; project: Project; io: WatchIo; at: Date }
/** What one look at one source gave: the new snapshot, the lines of what changed since `prev`, outside text for the agent. */
export interface SourcePoll { snap: unknown; changes: string[]; detail: { who: string; text: string }[] }

/** One look at one source. Without `prev` it is the first look: it only takes the start, nothing is a change. */
export async function pollSource(ctx: PollCtx, src: WatchSource, prev: unknown): Promise<SourcePoll> {
  const s = normalizeSource(src);
  const r = s.kind === 'github' ? await pollGithub(ctx, s, prev as GhSnap | undefined)
    : s.kind === 'tracker' ? await pollTracker(ctx, s, prev as TrackerSnap | undefined)
      : s.kind === 'slack' ? await pollSlack(ctx, s, prev as SlackSnap | undefined)
        : pollGoals(ctx, prev as GoalsSnap | undefined);
  const size = JSON.stringify(r.snap).length;
  if (size > MAX_SNAPSHOT) throw new Error(`источник слишком велик для наблюдения: снимок ${Math.round(size / 1024)} КБ при пределе ${MAX_SNAPSHOT / 1024} КБ, сузь его`);
  if (prev === undefined) return { snap: r.snap, changes: [], detail: [] };
  return r;
}

// ------------------------------------------------------------------ GitHub
interface PrSnap { t: string; s: string; d: boolean; h: string; a: string; c: number; rt: number; ck: Record<string, string>; rv: Record<string, string> }
interface GhSnap { prs: Record<string, PrSnap> }
const PR_FIELDS = 'number title state isDraft headRefOid author { login } comments { totalCount } reviewThreads { totalCount } reviews(last: 50) { nodes { id state author { login } } } commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes { __typename ... on CheckRun { name conclusion status } ... on StatusContext { context state } } } } } } }';
interface GhPr {
  number: number; title: string; state: string; isDraft: boolean; headRefOid: string; author: { login: string } | null; comments?: { totalCount: number }; reviewThreads?: { totalCount: number };
  reviews?: { nodes: { id: string; state: string; author: { login: string } | null }[] };
  commits?: { nodes: { commit: { statusCheckRollup: { contexts: { nodes: { __typename?: string; name?: string; conclusion?: string | null; status?: string; context?: string; state?: string }[] } } | null } }[] };
}
/** A check that has not finished is «pending»: going there is no news, coming out of it is. */
const checkState = (c: { conclusion?: string | null; status?: string; state?: string }) => {
  const v = (c.conclusion ?? (c.status && c.status !== 'COMPLETED' ? 'PENDING' : c.state) ?? 'PENDING').toLowerCase();
  return ['pending', 'queued', 'in_progress', 'expected', 'waiting', 'requested'].includes(v) ? 'pending' : v;
};
function prSnap(p: GhPr): PrSnap {
  const ck: Record<string, string> = {};
  for (const c of p.commits?.nodes?.[0]?.commit.statusCheckRollup?.contexts.nodes ?? []) { const name = c.name ?? c.context; if (name) ck[name] = checkState(c); }
  const rv: Record<string, string> = {};
  for (const r of p.reviews?.nodes ?? []) rv[r.id] = `${r.state.toLowerCase()}:${r.author?.login ?? '?'}`;
  return { t: p.title, s: p.state, d: p.isDraft, h: p.headRefOid, a: p.author?.login ?? '', c: p.comments?.totalCount ?? 0, rt: p.reviewThreads?.totalCount ?? 0, ck, rv };
}
const plural = (n: number, one: string, few: string, many: string) => { const m = n % 10; const h = n % 100; return `${n} ${m === 1 && h !== 11 ? one : m >= 2 && m <= 4 && (h < 12 || h > 14) ? few : many}`; };

async function pollGithub(ctx: PollCtx, s: Extract<WatchSource, { kind: 'github' }>, prev: GhSnap | undefined): Promise<SourcePoll> {
  const [owner, name] = s.repo.split('/') as [string, string];
  const query = s.prs
    ? `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${s.prs.map((n) => `p${n}: pullRequest(number: ${n}) { ${PR_FIELDS} }`).join(' ')} } }`
    : `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { pullRequests(states: OPEN, first: 100, orderBy: { field: UPDATED_AT, direction: DESC }) { pageInfo { hasNextPage } nodes { ${PR_FIELDS} } } } }`;
  const data = await ctx.io.gh(query, { owner, name }, ctx.project.ghUser) as { repository?: Record<string, unknown> | null } | null;
  const repo = data?.repository;
  if (!repo) throw new Error(`репозиторий ${s.repo} не найден или нет доступа`);
  const list: GhPr[] = s.prs ? s.prs.map((n) => repo[`p${n}`] as GhPr | null).filter((p): p is GhPr => !!p) : ((repo.pullRequests as { nodes?: GhPr[] } | undefined)?.nodes ?? []);
  if (!s.prs && (repo.pullRequests as { pageInfo?: { hasNextPage?: boolean } } | undefined)?.pageInfo?.hasNextPage) throw new Error(`в ${s.repo} больше 100 открытых PR: сузь наблюдение (author или prs), иначе часть PR не видна`);
  if (s.prs && list.length !== s.prs.length) throw new Error(`в ${s.repo} нет PR ${s.prs.filter((n) => !list.some((p) => p.number === n)).map((n) => `#${n}`).join(', ')}`);
  const snap: GhSnap = { prs: {} };
  for (const p of list) if (!s.author || p.author?.login.toLowerCase() === s.author) snap.prs[String(p.number)] = prSnap(p);
  const changes: string[] = [];
  if (prev) {
    for (const [n, b] of Object.entries(snap.prs)) {
      const a = prev.prs[n]; const head = `${s.repo} PR #${n} «${b.t}»`;
      if (!a) { changes.push(`${head}: новый PR от ${b.a || 'неизвестного автора'}${b.d ? ' (черновик)' : ''}`); continue; }
      const what: string[] = [];
      if (a.s !== b.s) what.push(`состояние ${a.s.toLowerCase()} → ${b.s.toLowerCase()}`);
      if (a.d !== b.d) what.push(b.d ? 'снова черновик' : 'вышел из черновика');
      if (a.h !== b.h) what.push('новые коммиты');
      for (const c of [...new Set([...Object.keys(a.ck), ...Object.keys(b.ck)])].sort()) {
        const x = a.ck[c]; const y = b.ck[c];
        if (x !== y && y && y !== 'pending') what.push(`проверка ${c}: ${y}`);
      }
      for (const [id, v] of Object.entries(b.rv)) if (a.rv[id] !== v) { const [state, who] = v.split(':'); what.push(`ревью ${state} от ${who}`); }
      if (b.c > a.c) what.push(`+${plural(b.c - a.c, 'комментарий', 'комментария', 'комментариев')}`);
      if (b.rt > a.rt) what.push(`+${plural(b.rt - a.rt, 'обсуждение', 'обсуждения', 'обсуждений')} в коде`);
      if (what.length) changes.push(`${head}: ${what.join('; ')}`);
    }
    for (const [n, a] of Object.entries(prev.prs)) if (!snap.prs[n]) changes.push(`${s.repo} PR #${n} «${a.t}»: больше не открыт (влит или закрыт)`);
  }
  return { snap, changes, detail: [] };
}

// ------------------------------------------------------------------ tracker
interface IssueSnap { t: string; s: string; u: string; c: number }
type TrackerSnap = Record<string, IssueSnap>;
function trackerQuery(project: Project, s: Extract<WatchSource, { kind: 'tracker' }>): string {
  if (s.jql) return /\border\s+by\b/i.test(s.jql) ? s.jql : `${s.jql} ORDER BY updated DESC`;
  if (s.keys) return `key in (${s.keys.join(', ')}) ORDER BY updated DESC`;
  const scope = project.trackerProject?.trim();
  if (!scope) throw new TeamError('у проекта не задана область в трекере: укажи jql или keys');
  // the project's scope: what is open, and what changed lately, so a closed issue is seen closing instead of piling up
  return `${/^[A-Z][A-Z0-9]*$/.test(scope) ? `project = ${scope}` : `(${scope})`} AND (statusCategory != Done OR updated >= -${RECENT_DAYS}d) ORDER BY updated DESC`;
}
/** How long a done issue of the project's scope stays in a watcher's view after its last change. */
const RECENT_DAYS = 14;
/** How many issues a tracker watcher may see at once (their snapshot fits MAX_SNAPSHOT), and how many of those that left its query it looks up per poll. */
const MAX_ISSUES = 400; const MAX_LOOKUPS = 20;

async function pollTracker(ctx: PollCtx, s: Extract<WatchSource, { kind: 'tracker' }>, prev: TrackerSnap | undefined): Promise<SourcePoll> {
  const tracker = ctx.team.gateway.tracker;
  if (!tracker.search) throw new TeamError('трекер не умеет искать: наблюдение за ним не подключено');
  const hits = await tracker.search(trackerQuery(ctx.project, s), MAX_ISSUES);
  const snap: TrackerSnap = {};
  for (const h of hits) snap[h.key] = { t: h.title.slice(0, 80), s: h.status, u: h.updatedAt, c: h.comments };
  const changes: string[] = []; const detail: { who: string; text: string }[] = [];
  if (prev) {
    const look: { key: string; since: string }[] = [];
    for (const [k, b] of Object.entries(snap)) {
      const a = prev[k]; const head = `${k} «${b.t}»`;
      if (!a) { changes.push(`${head}: новая в выборке (${b.s})`); continue; }
      const what: string[] = [];
      if (a.s !== b.s) what.push(`${a.s} → ${b.s}`);
      if (b.c > a.c) what.push(`+${plural(b.c - a.c, 'комментарий', 'комментария', 'комментариев')}`);
      if (!what.length && a.u !== b.u) what.push('изменена');
      if (what.length) changes.push(`${head}: ${what.join(', ')}`);
      if (a.s !== b.s || b.c > a.c) look.push({ key: k, since: a.u });
    }
    // an issue that left the query is looked up before anything is said about it: it may only have aged out of the
    // scope's window, and then there is nothing to tell. Those not looked up this time stay for the next poll.
    const gone = Object.entries(prev).filter(([k]) => !snap[k]);
    for (const [k, a] of gone.slice(MAX_LOOKUPS)) snap[k] = a;
    for (const [k, a] of gone.slice(0, MAX_LOOKUPS)) {
      const i = await tracker.get(k); const head = `${k} «${a.t}»`;
      if (!i) { changes.push(`${head}: удалена или больше не доступна`); continue; }
      const what: string[] = [];
      if (i.key !== k) what.push(`перенесена, теперь ${i.key}`);
      if (i.status !== a.s) what.push(`${a.s} → ${i.status}`);
      if (i.comments.length > a.c) what.push(`+${plural(i.comments.length - a.c, 'комментарий', 'комментария', 'комментариев')}`);
      // edited out of the query (another component, assignee, sprint): a change of its own, not an aging out
      if (!what.length && i.updatedAt !== a.u) what.push('изменена');
      if (what.length) { changes.push(`${head}: ${what.join(', ')}, вышла из выборки`); look.push({ key: i.key, since: a.u }); }
    }
    // who moved it and what was written: the issue itself, only for those that moved, at most ten
    const lines: string[] = [];
    for (const { key, since } of look.slice(0, 10)) {
      const i = await tracker.get(key);
      if (!i) continue;
      for (const h of i.statusHistory ?? []) if (h.at > since) lines.push(`${key}: ${h.from} → ${h.to} (${h.author})`);
      for (const c of i.comments) if (c.at > since) lines.push(`${key}, комментарий ${c.author}: ${c.text.replace(/\s+/g, ' ').slice(0, 600)}`);
    }
    if (lines.length) detail.push({ who: 'трекер', text: lines.join('\n').slice(0, MAX_DETAIL) });
  }
  return { snap, changes, detail };
}

// ------------------------------------------------------------------ Slack
interface SlackSnap { newest: string }
async function pollSlack(ctx: PollCtx, s: Extract<WatchSource, { kind: 'slack' }>, prev: SlackSnap | undefined): Promise<SourcePoll> {
  const gw = ctx.team.gateway;
  // the first look starts from now: it checks the source can be read and marks where the next one starts
  const oldest = prev?.newest ?? `${Math.floor(ctx.at.getTime() / 1000)}.000000`;
  const r = await gw.readWatch({ key: `${ctx.schedule.id}|${sourceKey(s)}`, channel: s.channel, ...(s.thread ? { thread: s.thread } : {}), oldest });
  if (r.error || !r.messages) throw new Error(r.error ?? 'Slack не вернул сообщения');
  const newest = r.messages.reduce((m, x) => (Number(x.ts) > Number(m) ? x.ts : m), oldest);
  const fresh = r.messages.filter((m) => Number(m.ts) > Number(oldest) && m.text.trim() && (!s.from || m.authorId === s.from));
  const snap: SlackSnap = { newest };
  const where = `Slack ${s.channel}${s.thread ? `, тред ${s.thread}` : ''}`;
  // more was written than one look reads: the newest are read, the older ones are told about, and the next look
  // starts from the newest, so the watcher does not get stuck on an ever growing range
  const gap = prev && r.gap ? [`в ${where} с прошлой проверки сообщений больше, чем читается за раз: прочитаны новейшие${r.messages.length ? ` с ${r.messages[0]!.ts}` : ''}, более ранние после ${oldest} не прочитаны; прочитай канал сам (outside_read)`] : [];
  if (!prev || !fresh.length) return { snap, changes: gap, detail: [] };
  const authors = [...new Set(fresh.map((m) => m.author || m.authorId))].join(', ');
  const what = `${plural(fresh.length, 'новое сообщение', 'новых сообщения', 'новых сообщений')} в ${where} от ${authors}`;
  const found = gw.recordWatchFind({ scheduleId: ctx.schedule.id, agentId: ctx.schedule.agentId, title: ctx.schedule.title, what, text: r.output ?? fresh.map((m) => `${m.ts} ${m.author}: ${m.text}`).join('\n') });
  return {
    snap, changes: [`${what} (прочитанное: ${found.id})`, ...gap],
    detail: [{ who: 'Slack', text: fresh.map((m) => `[${s.channel}${s.thread ? ` тред ${s.thread}` : ''}, ts ${m.ts}] ${m.author || m.authorId}${m.authorId ? ` (${m.authorId})` : ''}:\n${m.text}`).join('\n\n').slice(0, MAX_DETAIL) }],
  };
}

// ------------------------------------------------------------------ goal boards
interface GoalSnap { t: string; st: string; due: string | null; items: Record<string, { s: string; n: string }> }
type GoalsSnap = Record<string, GoalSnap>;
const WIDGET_STATE: Record<string, string> = { not_started: 'не начата', in_progress: 'в работе', check: 'на проверке', accepted: 'принята', paused: 'на паузе', blocked: 'заблокирована' };

/**
 * The boards of the project's active goals as a watcher compares them: what the code computes (task states,
 * assignees, the owner's pauses, blockers) and not what the PM arranges (tracks, labels, outside items), so the PM's
 * own edits of a layout do not wake the PM again.
 */
export function goalsSnapshot(team: Team, projectId: string): GoalsSnap {
  const snap: GoalsSnap = {};
  for (const g of team.goals.list(projectId, 'active')) {
    const w = team.goals.widget(g.id);
    const items: GoalSnap['items'] = {};
    const task = (t: WidgetTask) => { items[`t:${t.taskId}`] = { s: `${t.state}|${t.assignee ?? ''}|${t.paused ? 'pause' : ''}`, n: t.label || t.title }; };
    const add = (i: WidgetItem) => {
      if (i.kind === 'task') task(i);
      else if (i.kind === 'accepted_run') i.items.forEach(task);
      else if (i.type !== 'external') items[`b:${i.type}:${i.decisionId ?? i.messageId ?? i.gapId ?? `${i.holds ?? ''}:${i.label}`}`] = { s: i.owner ? 'owner' : 'team', n: i.label };
    };
    for (const tr of w.tracks) tr.items.forEach(add);
    for (const a of w.assembly) add(a as WidgetItem);
    snap[g.id] = { t: g.title, st: g.status, due: g.dueDate, items };
  }
  return snap;
}

function pollGoals(ctx: PollCtx, prev: GoalsSnap | undefined): SourcePoll {
  const snap = goalsSnapshot(ctx.team, ctx.project.id);
  const changes: string[] = [];
  if (prev) {
    for (const [id, b] of Object.entries(snap)) {
      const a = prev[id]; const head = `цель «${b.t}» (${id})`;
      if (!a) { changes.push(`${head}: новая активная цель`); continue; }
      const what: string[] = [];
      if (a.t !== b.t) what.push(`переименована из «${a.t}»`);
      if (a.due !== b.due) what.push(`срок ${a.due ?? 'не задан'} → ${b.due ?? 'не задан'}`);
      const state = (sig: string) => { const [st, who, pause] = sig.split('|'); return `${WIDGET_STATE[st!] ?? st}${who ? `, ${who}` : ''}${pause ? ', пауза владельца' : ''}`; };
      for (const [k, x] of Object.entries(b.items)) {
        const y = a.items[k];
        if (k.startsWith('t:')) { if (!y) what.push(`новая задача «${x.n}» (${state(x.s)})`); else if (y.s !== x.s) what.push(`задача «${x.n}»: ${state(y.s)} → ${state(x.s)}`); }
        else if (!y) what.push(`новый блокер: ${x.n}${x.s === 'owner' ? ' (ждёт владельца)' : ''}`);
        else if (y.s !== x.s) what.push(`блокер «${x.n}»: ${x.s === 'owner' ? 'теперь ждёт владельца' : 'больше не ждёт владельца'}`);
      }
      for (const [k, y] of Object.entries(a.items)) if (!b.items[k]) what.push(k.startsWith('t:') ? `задача «${y.n}» ушла с доски` : `блокер снят: ${y.n}`);
      if (what.length) changes.push(`${head}: ${what.join('; ')}`);
    }
    for (const [id, a] of Object.entries(prev)) if (!snap[id]) changes.push(`цель «${a.t}» (${id}) больше не активна`);
  }
  return { snap, changes, detail: [] };
}
