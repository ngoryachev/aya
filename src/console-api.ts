import { CLASS_TITLES, TASK_STATUSES, type Agent, type AgentRun, type Decision, type Message, type Package, type Pause, type Project, type Role, type Task, type Wakeup } from './types.js';
import { localDay } from './pauses.js';
import { TeamError, type Team } from './team.js';
import type { SqlValue } from './db.js';
import { builtinPrompt } from './seed.js';
import { REVERT_REASONS } from './knowledge.js';
import { REASON_TITLES, rolePromptText, type Runtime } from './runtime.js';
import { ownerActions, spentByAgent } from './archive.js';
import { CLASSES, STRICTNESS } from './guard/axes.js';
import type { GuardCheckRow } from './guard/hook.js';

/**
 * What each page of the console reads, one piece at a time, instead of the whole state: the same team functions as
 * `/api/state`, so ids, statuses and counters are the same, cut to what the page shows.
 */

/** A list item shows the beginning of a text; the whole of it is a request away. */
export const PREVIEW_CHARS = 600;
/** A message opened on its own: a read result is shown up to this, with a link to the rest. */
export const DETAIL_CHARS = 4000;
export const PAGE = 30;

/** Where the first `n` characters of a text end, counted as SQLite counts them (code points): a cut never splits a character. */
const endOf = (s: string, n: number) => { let end = 0; for (let k = 0; end < s.length && k < n; k++) end += s.codePointAt(end)! > 0xffff ? 2 : 1; return end; };
/** How many characters a text has, counted the same way. */
const charCount = (s: string) => { let k = 0; for (let i = 0; i < s.length; k++) i += s.codePointAt(i)! > 0xffff ? 2 : 1; return k; };
const clip = (t: string | null | undefined, n: number) => { const s = t ?? ''; const end = endOf(s, n); return end < s.length ? `${s.slice(0, end)}…` : s; };

/** An opaque cursor of a list ordered newest first: the time and the id of the last row given out. */
export const cursor = {
  encode: (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString('base64url'),
  decode: (c: string | undefined | null): [string, string] | null => {
    if (!c) return null;
    try { const v = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')) as unknown; return Array.isArray(v) && v.length === 2 && v.every((x) => typeof x === 'string') ? v as [string, string] : null; } catch { return null; }
  },
};
/** The keyset condition for the rows after a cursor, newest first. */
const after = (c: [string, string] | null, at = 'created_at', id = 'id'): { sql: string; params: SqlValue[] } => (c ? { sql: ` AND (${at} < ? OR (${at} = ? AND ${id} < ?))`, params: [c[0], c[0], c[1]] } : { sql: '', params: [] });
const limitOf = (v: string | undefined, def = PAGE) => Math.max(1, Math.min(100, Number(v) || def));

export function consoleApi(team: Team, runtime: Runtime) {
  const { db } = team;
  const projects = () => db.all<Project>('projects', '1=1 ORDER BY created_at DESC');
  /** The project a read is about: the one asked for, else the newest, as `/api/state` picks it. */
  const projectIdOf = (q?: string | null): string | null => q || projects()[0]?.id || null;

  // ------------------------------------------------------------------ the owner's assignments
  /** Assignments the owner wants to keep in sight: they stay on the page however many came after. */
  const pins = (): string[] => { try { return JSON.parse(db.setting('assignments.pinned') ?? '[]') as string[]; } catch { return []; } };
  type WakeRow = { id: string; agentId: string; payload: string; status: string; createdAt: string; startedAt: string | null };
  const WAKE_COLS = 'id, agent_id agentId, payload, status, created_at createdAt, started_at startedAt';
  /** An assignment with the answer of the turn that took it. */
  const assignmentOf = (w: WakeRow, pinned: string[]) => {
    const p = JSON.parse(w.payload) as { text?: string; taskId?: string | null };
    const run = w.startedAt ? db.one<AgentRun>('agent_runs', 'agent_id = ? AND started_at >= ? ORDER BY started_at', w.agentId, w.startedAt) : undefined;
    return { id: w.id, agentId: w.agentId, text: p.text ?? '', taskId: p.taskId ?? null, createdAt: w.createdAt, status: w.status === 'queued' ? 'queued' : !run || run.status === 'running' ? 'running' : run.status, answer: run && run.status !== 'running' ? run.summary : '', error: run?.error ?? null, answeredAt: run?.endedAt ?? null, costUsd: run?.costUsd ?? 0, pinned: pinned.includes(w.id) };
  };
  /** The latest 200 assignments of these agents and the pinned ones: what `/api/state` and `/api/assignments` give. */
  const assignmentsOf = (agents: Agent[]) => {
    const pinned = pins(); const ids = agents.map((a) => a.id); const marks = (xs: string[]) => xs.map(() => '?').join(',') || "''";
    const recent = db.query<WakeRow>(`SELECT ${WAKE_COLS} FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks(ids)}) ORDER BY created_at DESC LIMIT 200`, ...ids);
    const kept = pinned.length ? db.query<WakeRow>(`SELECT ${WAKE_COLS} FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks(ids)}) AND id IN (${marks(pinned)})`, ...ids, ...pinned).filter((w) => !recent.some((r) => r.id === w.id)) : [];
    return [...recent, ...kept].map((w) => assignmentOf(w, pinned));
  };

  /** What stands still until the owner acts, in the given projects. */
  const waitingOf = (ps: Project[], all: Agent[]) => {
    const name = (id: string) => ps.find((p) => p.id === id)?.name ?? db.get<Project>('projects', id)?.name ?? '';
    const inScope = new Set(ps.map((p) => p.id));
    return [
      ...ps.flatMap((p) => team.decisions.list(p.id).filter((d) => !d.postponedAt && (d.status === 'candidate' || (d.status === 'awaiting' && d.decider?.kind === 'owner'))).map((d) => { const t = d.taskId ? db.get<Task>('tasks', d.taskId) : undefined; return {
        projectId: p.id, project: p.name, kind: 'decision' as const, page: 'decisions', id: d.id, title: d.title, at: d.createdAt, status: d.status,
        by: all.find((a) => a.id === d.agentId)?.alias ?? '', context: d.context, rationale: d.rationale, options: d.options, recommendation: d.recommendation,
        proposedPivotal: d.proposedPivotal, proposedDecider: d.proposedDecider, proposedDeciderName: d.proposedDecider.kind === 'self' ? all.find((a) => a.id === d.agentId)?.alias ?? 'агент' : d.proposedDecider.kind === 'agent' ? all.find((a) => a.id === d.proposedDecider.id)?.alias ?? 'агент' : d.proposedDecider.kind === 'persona' && d.proposedDecider.id ? team.persona(d.proposedDecider.id).name : 'владелец',
        executorUrl: t ? team.exec.pageUrl(t) : null, prUrl: t?.prUrl ?? null }; })),
      ...ps.flatMap((p) => team.gateway.messages(p.id, 'pending_approval').map((m) => ({ projectId: p.id, project: p.name, kind: 'message' as const, page: 'messages', id: m.id, at: m.createdAt, title: m.draftText.replace(/\s+/g, ' ').slice(0, 200), draft: m.draftText,
        by: all.find((a) => a.id === m.agentId)?.alias ?? '', to: m.action?.type === 'tracker_update' ? `трекер ${m.action.key}` : m.action?.type === 'tracker_create' ? `трекер ${m.action.project}, новая задача` : m.action?.type === 'thread_reply' ? `тред в канале ${m.action.conversation}` : m.action?.type === 'reaction' ? `реакция в канале ${m.action.conversation}` : m.kind === 'read' ? 'чтение Slack' : m.action?.type === 'outside_call' ? `коннектор ${m.action.server} / ${m.action.tool}` : m.action ? 'канал ревью' : m.personaId ? team.persona(m.personaId).name : '' }))),
      // finished work the owner merges himself: it goes nowhere until he does
      ...ps.filter((p) => p.mergeBy === 'owner').flatMap((p) => team.tasks(p.id).filter((t) => (t.executorRef || t.prUrl) && t.executorKind !== 'review' && !t.merged && !team.prClosed(t) && (t.status === 'verify' || t.status === 'done')).map((t) => ({
        projectId: p.id, project: p.name, kind: 'merge' as const, page: 'tasks', id: t.id, title: t.title, at: t.updatedAt, status: t.status, prUrl: t.prUrl, executorUrl: team.exec.pageUrl(t),
        by: t.assigneeId ? all.find((a) => a.id === t.assigneeId)?.alias ?? '' : '', into: t.workBase ?? p.baseBranch ?? 'основная ветка', accepted: t.status === 'done' }))),
      ...team.personProposals('proposed').filter((x) => inScope.has(x.projectId)).map((x) => ({ projectId: x.projectId, project: name(x.projectId), kind: 'person' as const, page: 'personas', id: x.id, title: `${x.name}${x.title ? `, ${x.title}` : ''}`, at: x.createdAt, by: all.find((y) => y.id === x.agentId)?.alias ?? '', expertise: x.expertise, why: x.why, source: x.source, address: x.address, similarTo: x.similarTo })),
      ...team.gateway.contacts().filter((x) => x.status === 'pending').map((x) => { const a = all.find((y) => y.id === x.agentId); return a && inScope.has(a.projectId) ? { projectId: a.projectId, project: name(a.projectId), kind: 'contact' as const, page: 'messages', agentId: x.agentId, personaId: x.personaId, title: `${a.alias} → ${team.persona(x.personaId).name}`, at: x.createdAt } : null; }).filter((x): x is NonNullable<typeof x> => !!x),
    ];
  };

  /** Everything the owner deals with on the dashboard of assignments, of every project: the whole of `/api/assignments`. */
  function exportAll() {
    const ps = db.all<Project>('projects'); const all = db.all<Agent>('agents');
    const name = (id: string) => ps.find((p) => p.id === id)?.name ?? '';
    return { exportedAt: new Date().toISOString(), waiting: waitingOf(ps, all), assignments: assignmentsOf(all).map((x) => { const a = all.find((y) => y.id === x.agentId)!; return { ...x, agent: a.alias, role: team.role(a.roleId).title, projectId: a.projectId, project: name(a.projectId) }; }),
      // what the teams had no means to do: things to add to the tool, not questions to answer
      gaps: team.gaps(undefined, 'open').map((g) => ({ ...g, project: name(g.projectId), agent: all.find((a) => a.id === g.agentId)?.alias ?? '', task: g.taskId ? db.get<Task>('tasks', g.taskId)?.title ?? null : null })),
      // what the agents wanted the owner to know at once, the latest first
      reports: team.openReports().map((e) => ({ id: e.id, at: e.ts, projectId: e.projectId, project: e.projectId ? name(e.projectId) : '', agent: all.find((a) => a.id === e.actorId)?.alias ?? '', text: e.payload.text ?? '' })),
      // work that is with the executor right now: the owner may want to look at it there
      atExecutor: db.all<Task>('tasks', "executor_ref IS NOT NULL AND status = 'in_progress'").map((t) => ({ projectId: t.projectId, project: name(t.projectId), taskId: t.id, title: t.title, executorStatus: t.executorStatus, executorUrl: team.exec.pageUrl(t) })) };
  }

  // ------------------------------------------------------------------ the project at a glance
  /** The agents of a project with what they are doing and what they cost, archived turns included. */
  function agentsOf(projectId: string, clipRun = 0) {
    const list = team.agents(projectId); const spent = spentByAgent(db, list.map((a) => a.id));
    return list.map((a) => {
      const lastRun = db.one<AgentRun>('agent_runs', 'agent_id = ? ORDER BY started_at DESC', a.id) ?? null;
      return {
        ...a, running: runtime.isRunning(a.id),
        queued: db.all<Wakeup>('wakeups', "agent_id = ? AND status = 'queued' ORDER BY created_at", a.id).map((w) => ({ id: w.id, reason: w.reason, title: REASON_TITLES[w.reason] ?? w.reason })),
        lastRun: lastRun && clipRun ? { ...lastRun, summary: clip(lastRun.summary, clipRun) } : lastRun,
        costUsd: spent.get(a.id) ?? 0,
      };
    });
  }

  /** The metrics of a project: the same numbers `/api/state` shows, archived turns and events counted in. */
  function metrics(projectId: string, decisions = team.decisions.list(projectId)) {
    const spent = [...spentByAgent(db, team.agents(projectId).map((a) => a.id)).values()].reduce((s, x) => s + x, 0);
    const classified = decisions.filter((d) => d.classifiedBy === 'owner');
    return {
      spentUsd: spent, ownerActions: ownerActions(db, projectId),
      decisions: { total: decisions.length, open: decisions.filter((d) => d.status === 'candidate' || d.status === 'awaiting').length, autonomous: decisions.filter((d) => d.classifiedBy === 'autonomy').length },
      selfAssessmentMatch: classified.length ? classified.filter((d) => d.reinforcement.pivotalMatch && d.reinforcement.deciderMatch && d.reinforcement.classMatch).length / classified.length : null,
      recommendationMatch: (() => { const r = decisions.filter((d) => d.status === 'resolved'); return r.length ? r.filter((d) => d.reinforcement.recommendationMatch).length / r.length : null; })(),
      misses: decisions.filter((d) => d.classifiedBy === 'autonomy' && d.reinforcement.overridden).length,
      expertRequests: db.query<{ n: number }>("SELECT COUNT(*) n FROM messages WHERE project_id = ? AND direction = 'out' AND status = 'sent' AND kind IN ('decision_package','question')", projectId)[0]!.n,
    };
  }

  /** What the shell of the console needs on every page: projects, people, roles without their texts, the team. */
  function meta(q?: string | null) {
    const ps = projects().map(({ memory: _m, ...p }) => ({ ...p, repos: team.repos(p as Project) }));
    const projectId = projectIdOf(q);
    const roles = db.all<Role>('roles').map(({ prompt, memory: _m, ...r }) => ({ ...r, customPrompt: !prompt.endsWith('.md'), builtin: !!builtinPrompt(r.name) }));
    return {
      projects: ps, projectId, roles, personas: team.personas(), classes: CLASS_TITLES, taskStatuses: TASK_STATUSES, reasonTitles: REASON_TITLES, revertReasons: REVERT_REASONS,
      agents: projectId ? team.agents(projectId).map((a) => ({ id: a.id, alias: a.alias, roleId: a.roleId, projectId: a.projectId, reportsTo: a.reportsTo, status: a.status, model: a.model })) : [],
    };
  }

  /** What needs the owner, the counters and the goals: the badges of the menu and the overview. */
  function summary(q?: string | null) {
    const projectId = projectIdOf(q);
    if (!projectId) return { projectId: null };
    team.project(projectId);
    const decisions = team.decisions.list(projectId); const tasks = team.tasks(projectId);
    const byStatus: Record<string, number> = {}; for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
    const pending = db.query<{ n: number }>("SELECT COUNT(*) n FROM messages WHERE project_id = ? AND status = 'pending_approval'", projectId)[0]!.n;
    const agents = team.agents(projectId); const ids = new Set(agents.map((a) => a.id));
    const contacts = team.gateway.contacts().filter((x) => x.status === 'pending' && ids.has(x.agentId)).length;
    const counts = team.goals.summaries(projectId);
    return {
      projectId,
      attention: {
        decisions: decisions.filter((x) => (!x.postponedAt && (x.status === 'candidate' || (x.status === 'awaiting' && x.decider?.kind === 'owner'))) || (x.needsReview && !x.reviewed && x.status === 'resolved')).length,
        messages: pending + contacts,
      },
      tasks: { total: tasks.length, byStatus },
      checkpointsOpen: team.exec.checkpoints(projectId).filter((c) => c.status === 'open' || c.status === 'proposed').length,
      // put aside by the owner: waiting, but not for now
      postponed: decisions.filter((x) => x.postponedAt && (x.status === 'candidate' || x.status === 'awaiting')).length,
      goals: team.goals.list(projectId).map(({ layout: _, ...g }) => ({ ...g, counts: counts.get(g.id) })),
      agents: agents.map((a) => ({ id: a.id, status: a.status, running: runtime.isRunning(a.id), queued: db.query<{ n: number }>("SELECT COUNT(*) n FROM wakeups WHERE agent_id = ? AND status = 'queued'", a.id)[0]!.n })),
      metrics: metrics(projectId, decisions),
      reports: team.openReports(projectId).length,
      gaps: team.gaps(projectId, 'open').length,
    };
  }

  // ------------------------------------------------------------------ tasks
  /** The pause that covers a task, as its card shows it: its own, or its ticket's. */
  const pauseOf = (p: Pause | undefined) => (p ? { id: p.id, reason: p.reason, since: p.pausedAt, reviewOn: p.reviewOn, target: p.taskId ? 'task' as const : 'ticket' as const, ...(p.trackerKey ? { key: p.trackerKey } : {}) } : null);
  function taskView(t: Task, goalOf: Map<string, string | null>, pause: Pause | undefined) { return { ...t, dependsOn: team.deps(t.id), ready: team.isReady(t), goal: goalOf.get(t.id) ?? null, pause: pauseOf(pause) }; }
  function tasks(q?: string | null) {
    const projectId = projectIdOf(q); if (!projectId) return { projectId: null, tasks: [] };
    const all = team.tasks(projectId); const goalOf = team.goals.goalsOf(all); const pauses = team.pauses.activeByTask(projectId);
    // the checkpoints at the tech lead are named on the task's card
    const open = team.exec.checkpoints(projectId).filter((c) => c.status === 'open' || c.status === 'proposed').map((c) => ({ id: c.id, taskId: c.taskId, title: c.title, status: c.status }));
    // the list carries no descriptions: they are long, and the card reads one from /api/tasks/:id when it is opened
    return { projectId, tasks: all.map((t) => { const { description, ...v } = taskView(t, goalOf, pauses.get(t.id)); return { ...v, hasDescription: Boolean(description) }; }), checkpoints: open };
  }
  function task(id: string) {
    const t = team.task(id); const goalOf = team.goals.goalsOf(team.tasks(t.projectId));
    const checkpoints = team.exec.checkpoints(t.projectId).filter((c) => c.taskId === t.id).map((cp) => (cp.status === 'open' || cp.status === 'proposed' ? cp : { ...cp, payload: null, response: null }));
    return { ...taskView(t, goalOf, team.pauses.forTask(t)), executorUrl: team.exec.pageUrl(t), checkpoints };
  }

  // ------------------------------------------------------------------ decisions
  const isReview = (d: Decision) => d.status === 'resolved' && d.needsReview && !d.reviewed;
  const OPEN_SQL = "(status IN ('candidate','awaiting') OR (status = 'resolved' AND needs_review = 1 AND reviewed = 0))";
  const HISTORY_SQL = "((status = 'resolved' AND NOT (needs_review = 1 AND reviewed = 0)) OR status = 'cancelled')";
  function decisionView(d: Decision, withPrecedents: boolean) {
    const t = d.taskId ? db.get<Task>('tasks', d.taskId) : undefined;
    const a = db.get<Agent>('agents', d.agentId);
    return {
      ...d, taskTitle: t?.title ?? null,
      precedents: withPrecedents && d.status === 'candidate' ? team.decisions.precedents(d.projectId, `${d.title} ${d.context}`, d.klass).filter((x) => x.decision.id !== d.id).map((x) => ({ id: x.decision.id, title: x.decision.title, chosen: x.decision.chosen, label: team.decisions.label(x.decision, x.decision.chosen ?? '') })) : [],
      // the step the agent's role has for this class here: whether agreeing can hand the class over
      roleLevel: a && isReview(d) ? team.decisions.level(a.roleId, d.klass, d.projectId) : null,
    };
  }
  function decisions(q: string | null | undefined, section: string, c?: string, limit?: string) {
    const projectId = projectIdOf(q); if (!projectId) return { projectId: null, section, items: [], next: null, total: 0 };
    if (section === 'open') {
      const items = db.all<Decision>('decisions', `project_id = ? AND ${OPEN_SQL} ORDER BY created_at DESC, id DESC`, projectId);
      return { projectId, section, items: items.map((d) => decisionView(d, true)), next: null, total: items.length };
    }
    if (section !== 'history') throw new TeamError('section: open или history');
    const n = limitOf(limit); const k = after(cursor.decode(c));
    const rows = db.all<Decision>('decisions', `project_id = ? AND ${HISTORY_SQL}${k.sql} ORDER BY created_at DESC, id DESC LIMIT ${n + 1}`, projectId, ...k.params);
    const page = rows.slice(0, n); const last = page[page.length - 1];
    const total = db.query<{ n: number }>(`SELECT COUNT(*) n FROM decisions WHERE project_id = ? AND ${HISTORY_SQL}`, projectId)[0]!.n;
    return { projectId, section, items: page.map((d) => decisionView(d, false)), next: rows.length > n && last ? cursor.encode(last.createdAt, last.id) : null, total };
  }
  const decision = (id: string) => decisionView(team.decisions.get(id), true);

  // ------------------------------------------------------------------ messages
  /** What a list shows of a message: its text cut to a preview, the length of the whole. A draft waiting for the owner comes whole: he edits it. */
  function messageView(m: Message, lengths: Map<string, number>, chars = PREVIEW_CHARS) {
    const { draftText, finalText, ...rest } = m;
    const shown = ['blocked', 'rejected', 'pending_approval', 'pending_contact'].includes(m.status) ? draftText : (finalText || draftText);
    const length = m.truncated ? lengths.get(m.id) ?? charCount(shown) : charCount(shown);
    return { ...rest, text: clip(shown, chars), length, ...(m.status === 'pending_approval' ? { draftText } : {}), ...(m.truncated ? { full: `/api/messages/${m.id}/full` } : {}) };
  }
  const lengthsOf = (ms: Message[]) => team.gateway.readLengths(ms.filter((m) => m.truncated).map((m) => m.id));
  const SECTIONS: Record<string, string> = { pending: "status = 'pending_approval'", blocked: "status IN ('blocked','rejected')", correspondence: "status IN ('sent','received','pending_contact')" };
  function messages(q: string | null | undefined, section: string, c?: string, limit?: string) {
    const projectId = projectIdOf(q); if (!projectId) return { projectId: null, section, items: [], next: null, total: 0 };
    if (section === 'contacts') {
      const ids = new Set(team.agents(projectId).map((a) => a.id));
      const items = team.gateway.contacts().filter((x) => x.status === 'pending' && ids.has(x.agentId)).map((x) => ({ ...x, id: `contact:${x.agentId}:${x.personaId}` }));
      return { projectId, section, items, next: null, total: items.length };
    }
    const where = SECTIONS[section]; if (!where) throw new TeamError('section: contacts, pending, blocked или correspondence');
    const n = limitOf(limit); const k = after(cursor.decode(c));
    const rows = db.all<Message>('messages', `project_id = ? AND ${where}${k.sql} ORDER BY created_at DESC, id DESC LIMIT ${n + 1}`, projectId, ...k.params);
    const page = rows.slice(0, n); const last = page[page.length - 1]; const lengths = lengthsOf(page);
    const total = db.query<{ n: number }>(`SELECT COUNT(*) n FROM messages WHERE project_id = ? AND ${where}`, projectId)[0]!.n;
    return { projectId, section, items: page.map((m) => messageView(m, lengths)), next: rows.length > n && last ? cursor.encode(last.createdAt, last.id) : null, total };
  }
  /**
   * One message. Only what a read brought back is cut (its beginning, with a link to the whole); any other text comes
   * whole: a draft waiting for the owner is what he edits and sends, a cut one would go out cut.
   */
  function message(id: string) {
    const m = team.gateway.message(id);
    const dump = m.kind === 'read' && m.direction === 'in';
    const cut = (t: string) => (dump ? clip(t, DETAIL_CHARS) : t);
    return { ...messageView(m, lengthsOf([m]), DETAIL_CHARS), draftText: cut(m.draftText), finalText: m.finalText == null ? null : cut(m.finalText) };
  }
  function thread(q: string | null | undefined, threadId: string) {
    const projectId = projectIdOf(q);
    const ms = db.all<Message>('messages', 'thread_id = ? AND project_id = ? ORDER BY created_at, rowid', threadId, projectId ?? '');
    const lengths = lengthsOf(ms);
    return { projectId, threadId, messages: ms.map((m) => messageView(m, lengths, DETAIL_CHARS)) };
  }
  const messageStats = (q?: string | null) => { const projectId = projectIdOf(q); return { projectId, stats: projectId ? team.gateway.stats(projectId) : [], rules: team.gateway.approvalRules() }; };

  // ------------------------------------------------------------------ the dashboard of assignments
  /** What waits for the owner, the reports, the gaps and the work at the executor: of one project, or of all of them. */
  function inbox(q?: string | null) {
    const ps = q ? [team.project(q)] : db.all<Project>('projects'); const all = db.all<Agent>('agents');
    const scope = new Set(ps.map((p) => p.id)); const name = (id: string) => ps.find((p) => p.id === id)?.name ?? '';
    const agentIds = all.filter((a) => scope.has(a.projectId)).map((a) => a.id); const marks = agentIds.map(() => '?').join(',') || "''";
    const stat = db.query<{ total: number; done: number; active: number }>(`SELECT COUNT(*) total, SUM(status = 'done') done, SUM(status IN ('queued','running')) active FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks})`, ...agentIds)[0]!;
    const cost = db.query<{ s: number | null }>(`SELECT SUM(r.cost_usd) s FROM agent_runs r WHERE r.id IN (SELECT (SELECT x.id FROM agent_runs x WHERE x.agent_id = w.agent_id AND x.started_at >= w.started_at ORDER BY x.started_at LIMIT 1) FROM wakeups w WHERE w.reason = 'owner_note' AND w.started_at IS NOT NULL AND w.agent_id IN (${marks}))`, ...agentIds)[0]!.s ?? 0;
    return {
      projectId: q ?? null,
      waiting: waitingOf(ps, all),
      reports: team.openReports(q ?? undefined).filter((e) => !e.projectId || scope.has(e.projectId)).map((e) => ({ id: e.id, at: e.ts, projectId: e.projectId, project: e.projectId ? name(e.projectId) : '', agent: all.find((a) => a.id === e.actorId)?.alias ?? '', text: e.payload.text ?? '' })),
      gaps: team.gaps(q ?? undefined, 'open').map((g) => ({ ...g, project: name(g.projectId), agent: all.find((a) => a.id === g.agentId)?.alias ?? '', task: g.taskId ? db.get<Task>('tasks', g.taskId)?.title ?? null : null })),
      atExecutor: db.all<Task>('tasks', "executor_ref IS NOT NULL AND status = 'in_progress'").filter((t) => scope.has(t.projectId)).map((t) => ({ projectId: t.projectId, project: name(t.projectId), taskId: t.id, title: t.title, executorStatus: t.executorStatus, executorUrl: team.exec.pageUrl(t) })),
      assignments: { total: stat.total, done: stat.done ?? 0, active: stat.active ?? 0, costUsd: cost },
    };
  }
  /** The first line of an answer that says something: what the list shows of it. */
  const gist = (answer: string) => (answer.split('\n').map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/[*`]/g, '').trim()).find((l) => l.length > 20) ?? '').slice(0, 220);
  function assignmentFull(w: WakeRow, pinned: string[], all: Agent[], ps: Project[]) {
    const x = assignmentOf(w, pinned); const a = all.find((y) => y.id === x.agentId);
    return { ...x, agent: a?.alias ?? '', role: a ? team.role(a.roleId).title : '', projectId: a?.projectId ?? '', project: ps.find((p) => p.id === a?.projectId)?.name ?? '' };
  }
  /** The owner's assignments, newest first, in pages; the pinned ones come with the first page. Each with the gist of its answer. */
  function assignments(q: string | null | undefined, c?: string, limit?: string) {
    const ps = db.all<Project>('projects'); const all = db.all<Agent>('agents'); const pinned = pins();
    const agentIds = (q ? all.filter((a) => a.projectId === q) : all).map((a) => a.id); const marks = agentIds.map(() => '?').join(',') || "''";
    const n = limitOf(limit); const k = after(cursor.decode(c));
    const notPinned = pinned.length ? ` AND id NOT IN (${pinned.map(() => '?').join(',')})` : '';
    const rows = db.query<WakeRow>(`SELECT ${WAKE_COLS} FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks})${notPinned}${k.sql} ORDER BY created_at DESC, id DESC LIMIT ${n + 1}`, ...agentIds, ...pinned, ...k.params);
    const page = rows.slice(0, n); const last = page[page.length - 1];
    const short = (w: WakeRow) => { const x = assignmentFull(w, pinned, all, ps); return { ...x, answer: clip(x.answer, PREVIEW_CHARS), answerLength: charCount(x.answer), gist: gist(x.answer) }; };
    const top = !c && pinned.length ? db.query<WakeRow>(`SELECT ${WAKE_COLS} FROM wakeups WHERE reason = 'owner_note' AND agent_id IN (${marks}) AND id IN (${pinned.map(() => '?').join(',')}) ORDER BY created_at DESC`, ...agentIds, ...pinned) : [];
    const counts = Object.fromEntries(db.query<{ p: string; n: number }>("SELECT a.project_id p, COUNT(*) n FROM wakeups w JOIN agents a ON a.id = w.agent_id WHERE w.reason = 'owner_note' GROUP BY a.project_id").map((r) => [r.p, r.n]));
    return { projectId: q ?? null, pinned: top.map(short), items: page.map(short), next: rows.length > n && last ? cursor.encode(last.createdAt, last.id) : null, counts, projects: ps.map((p) => ({ id: p.id, name: p.name })) };
  }
  function assignment(id: string) {
    const w = db.query<WakeRow>(`SELECT ${WAKE_COLS} FROM wakeups WHERE id = ? AND reason = 'owner_note'`, id)[0];
    if (!w) throw new TeamError('поручение не найдено', 404);
    return assignmentFull(w, pins(), db.all<Agent>('agents'), db.all<Project>('projects'));
  }

  // ------------------------------------------------------------------ on demand
  const projectMemory = (q?: string | null) => { const id = projectIdOf(q); return { projectId: id, memory: id ? team.project(id).memory : '' }; };
  const globalMemory = () => ({ memory: team.globalMemory() });
  const agentMemory = (id: string) => ({ id, memory: team.agent(id).memory });
  const roleText = (id: string) => { const r = team.role(id); return { id: r.id, promptText: rolePromptText(r), memory: r.memory, customPrompt: !r.prompt.endsWith('.md'), builtin: !!builtinPrompt(r.name) }; };
  const lessons = () => ({ lessons: team.gateway.lessons() });
  const autonomy = (q?: string | null) => { const projectId = projectIdOf(q); return { projectId, stats: team.decisions.stats(projectId ?? undefined), levels: db.query('SELECT role_id roleId, klass, level FROM autonomy'), projectLevels: projectId ? db.query('SELECT role_id roleId, klass, level FROM project_autonomy WHERE project_id = ?', projectId) : [] }; };
  const knowledge = () => ({ knowledge: team.knowledge.list(), learning: team.knowledge.status(), revertReasons: REVERT_REASONS });
  /** The simulated outside world: questions nobody has answered yet, and the company tracker. */
  function world(q?: string | null) {
    const projectId = projectIdOf(q);
    const waiting = projectId ? db.all<Message>('messages', "project_id = ? AND direction = 'out' AND status = 'sent' AND persona_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.direction = 'in' AND r.thread_id = messages.thread_id AND r.created_at > messages.sent_at) ORDER BY created_at DESC LIMIT 500", projectId) : [];
    const lengths = lengthsOf(waiting);
    return {
      projectId,
      waiting: waiting.map((m) => { const d = m.decisionId ? db.get<Decision>('decisions', m.decisionId) : undefined; return { ...messageView(m, lengths, DETAIL_CHARS), decision: d ? { id: d.id, status: d.status, options: d.options } : null }; }),
      tracker: db.all('tracker_issues', '1=1 ORDER BY key'),
    };
  }
  const packages = (q?: string | null) => { const projectId = projectIdOf(q); return { projectId, packages: projectId ? db.all<Package>('packages', 'project_id = ? ORDER BY created_at DESC', projectId) : [] }; };
  const agents = (q?: string | null) => { const projectId = projectIdOf(q); return { projectId, agents: projectId ? agentsOf(projectId, 1500) : [] }; };

  // ------------------------------------------------------------------ the guard's check log
  /**
   * The shadow log of the agents' shell commands, newest first, in pages: filtered by class, agent, rows for review
   * (level 2) and rows in the spot check, with counts by class and of the two flags. Last 30 days (the rest is archived).
   */
  // a hand call that did not run (it waits for the owner, was refused, or the hand was off) is nothing to review
  // nor is one the owner approved before it ran (its run row: decision 'run' with the approval's request id)
  const FINAL_REVIEW = "level = 2 AND COALESCE(outcome, 'ok') IN ('ok', 'error') AND NOT (source = 'hand' AND decision = 'run' AND request_id IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM guard_checks m WHERE m.check_id = guard_checks.id)";
  function guardChecks(q: string | null | undefined, klass?: string, agentId?: string, c?: string, limit?: string, f: { review?: boolean; sample?: boolean } = {}) {
    const projectId = projectIdOf(q);
    const empty = { projectId, items: [], next: null, classes: CLASSES, strictness: STRICTNESS, counts: {} as Record<string, number>, flags: { review: 0, sample: 0 }, agents: [] as { id: string; alias: string }[] };
    if (!projectId) return empty;
    const projectAgents = team.agents(projectId).map((a) => ({ id: a.id, alias: a.alias }));
    if (klass && !(CLASSES as readonly string[]).includes(klass)) return { ...empty, agents: projectAgents };
    const where = ['project_id = ?']; const params: SqlValue[] = [projectId];
    if (agentId) { where.push('agent_id = ?'); params.push(agentId); }
    const flagRow = db.query<{ review: number | null; sample: number | null }>(`SELECT SUM(${FINAL_REVIEW}) review, SUM(sample) sample FROM guard_checks WHERE ${where.join(' AND ')}`, ...params)[0];
    const flags = { review: flagRow?.review ?? 0, sample: flagRow?.sample ?? 0 };
    // "for review" is level 2 of the final row of a command (derived from the level, not stored): a parser row that
    // the model reviewed counts by the model's row, so a command is listed and counted once
    if (f.review) where.push(FINAL_REVIEW);
    if (f.sample) where.push('sample = 1');
    // a command counts once in the class counts: the model's second opinion on it is a row of its own
    const counts = Object.fromEntries(db.query<{ k: string; n: number }>(`SELECT class k, COUNT(*) n FROM guard_checks WHERE ${where.join(' AND ')} AND (source = 'parser' OR (source = 'hand' AND outcome IN ('ok', 'error'))) GROUP BY class`, ...params).map((r) => [r.k, r.n]));
    if (klass) { where.push('class = ?'); params.push(klass); }
    const n = limitOf(limit); const k = after(cursor.decode(c), 'at', 'id');
    const rows = db.all<GuardCheckRow>('guard_checks', `${where.join(' AND ')}${k.sql} ORDER BY at DESC, id DESC LIMIT ${n + 1}`, ...params, ...k.params);
    const page = rows.slice(0, n); const last = page[page.length - 1];
    const alias = new Map(projectAgents.map((a) => [a.id, a.alias]));
    return {
      projectId, classes: CLASSES, strictness: STRICTNESS, counts, flags, agents: projectAgents,
      items: page.map((r) => ({ id: r.id, at: r.at, toolUseId: r.toolUseId, command: r.command, class: r.class, parts: r.parts ?? [], why: r.why, mode: r.mode, decision: r.decision, source: r.source, agentId: r.agentId, agent: alias.get(r.agentId) ?? r.agentId, role: r.role, taskId: r.taskId,
        level: r.level ?? null, sample: !!r.sample, reviewedBy: r.reviewedBy ?? null, reviewedAt: r.reviewedAt ?? null,
        server: r.server ?? null, tool: r.tool ?? null, outcome: r.outcome ?? null, error: r.error ?? null, requestId: r.requestId ?? null })),
      next: rows.length > n && last ? cursor.encode(last.at, last.id) : null,
    };
  }

  /** The guard's class table with the hosts of the project: what the "Таблица классов" page shows. */
  function guardTable(q: string | null | undefined) {
    const projectId = projectIdOf(q);
    return { ...team.guardTable.view(projectId), prodHosts: projectId ? team.guardHosts.prodHosts(projectId) : [], listedHosts: team.guardHosts.listedHosts(projectId), digestAt: team.guardDigest.at() };
  }

  /**
   * The cards of stopped commands of a project: open ones, or (`all`) the latest answered too. Each carries the
   * answers it offers now (`options`, from the one function the server checks every press against) and the service
   * model's opinion apart from everything else.
   */
  function guardCards(q: string | null | undefined, status?: string) {
    const projectId = projectIdOf(q);
    return { projectId, mode: db.setting('guard') === 'table' ? 'table' : 'current', cards: projectId ? team.guardCards.list(projectId, status === 'all' ? 'all' : 'open') : [] };
  }

  /**
   * The owner's pauses of a project: active ones (the default), lifted ones, or all; those due for review first. With
   * the day it is on the server and the time of the daily review.
   */
  function pauses(q?: string | null, status?: string | null) {
    const projectId = projectIdOf(q); const today = localDay();
    const s = status === 'lifted' || status === 'all' ? status : 'active';
    return { projectId, today, reviewAt: team.pauseReview.at(), pauses: projectId ? team.pauses.list(projectId, s, today) : [] };
  }

  return { pauses, projectIdOf, assignmentsOf, exportAll, agentsOf, metrics, meta, summary, tasks, task, decisions, decision, messages, message, thread, messageStats, inbox, assignments, assignment, projectMemory, globalMemory, agentMemory, roleText, lessons, autonomy, knowledge, world, packages, agents, guardChecks, guardTable, guardCards };
}
export type ConsoleApi = ReturnType<typeof consoleApi>;
