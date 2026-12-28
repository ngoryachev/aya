import { z } from 'zod';
import { newId, now } from './db.js';
import { SYSTEM, TeamError, type Actor, type Team } from './team.js';
import type { TeamEvent,
  Agent, Decision, Gap, Goal, GoalCounts, GoalLayout, GoalLayoutItem, GoalStatus, GoalWidget, Message, Package, Pause, Persona, Schedule, Task,
  WidgetAssembly, WidgetBlocker, WidgetItem, WidgetState, WidgetTask,
} from './types.js';

/** A line of the widget is one short label: a longer one is refused, a default one is cut. */
export const LABEL_MAX = 25;
/** The PM's schedule that keeps the widgets of a project's goals up to date: one per project, found by this title. */
export const GOAL_SCHEDULE_TITLE = 'Виджеты целей';
export const GOAL_SCHEDULE_TEXT = 'обнови виджеты целей: треки, метки, внешние блокеры, сборочные';
const GOAL_STATUSES = ['active', 'achieved', 'dropped'] as const;

const chars = (s: string) => [...s];
/** A task's title cut to a label. */
export const shortLabel = (s: string): string => { const c = chars(s.replace(/\s+/g, ' ').trim()); return c.length <= LABEL_MAX ? c.join('') : `${c.slice(0, LABEL_MAX - 1).join('').trimEnd()}…`; };
export function checkLabel(s: string) { if (chars(s).length > LABEL_MAX) throw new TeamError(`метка «${s}» длиннее ${LABEL_MAX} символов: сократи её`); }

// counted in characters, as checkLabel counts them, not in UTF-16 units
const label = z.string().min(1).refine((s) => chars(s).length <= LABEL_MAX, `сократи метку до ${LABEL_MAX} символов`);
/** The PM's layout of a goal's widget, as an agent hands it in: the whole of it at once. */
export const layoutSchema = z.object({
  tracks: z.array(z.object({
    title: z.string().optional().describe('Название трека, необязательно'),
    items: z.array(z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('task'), taskId: z.string(), label }),
      z.object({ kind: z.literal('external'), id: z.string().min(1).describe('Свой постоянный идентификатор, например ext-design'), label, who: z.string().min(1).describe('Чья это работа'), note: z.string().default(''), done: z.boolean().default(false), holds: z.string().optional().describe('Задача, которую эта работа держит') }),
      z.object({ kind: z.literal('blocker'), ref: z.object({ type: z.enum(['decision', 'message']), id: z.string() }), holds: z.string(), label: label.optional() }),
    ])),
  })),
  assembly: z.array(z.object({ taskId: z.string(), label })).default([]).describe('Сборочные задачи: зависят от задач из разных треков, стоят перед целью'),
});

/** The state a task shows in the widget. The owner's pause comes first: it says why nothing moves. */
export function widgetState(t: Pick<Task, 'status' | 'merged' | 'pausedReason'>): WidgetState {
  if (t.pausedReason) return 'paused';
  if (t.status === 'blocked') return 'blocked';
  if (t.status === 'done') return 'accepted';
  if (t.status === 'verify' || t.merged) return 'check';
  if (t.status === 'in_progress') return 'in_progress';
  return 'not_started';
}
const hidden = (t: Task) => t.status === 'obsolete' || t.status === 'cancelled';

/** Everything of one project the widgets are made of, read once for all its goals. */
interface Scope {
  tasks: Map<string, Task>; deps: Map<string, string[]>;
  /** Every decision of the project: the task it is about and where it stands. */
  decisions: Map<string, Decision>;
  pending: Message[]; waiting: Message[]; gaps: Gap[];
  /** Tasks gathered into a package that has not gone to the testers yet. */
  packaged: Set<string>;
  names: Map<string, string>; aliases: Map<string, string>;
  /** The owner's pause that covers each paused task. */
  pauses: Map<string, Pause>;
}

/**
 * Goals of a project and the widget of the progress to each: tracks of tasks from «Начало» down to «Цель», with what
 * holds the work placed right before what it holds. Everything but the PM's layout is computed on read.
 */
/** What changes a goal's board: the state of its work, decisions and the talk with people about it. */
const GOAL_EVENTS = /^(task\.(status|merged|blocked|assigned)|decision\.(candidate|classified|resolved|cancelled|overridden)|gateway\.(received|sent|approval_needed|rejected)|gap\.(reported|closed)|package\.)/;

export class Goals {
  constructor(private team: Team) {
    // the board is kept by the PM: as soon as something about a goal changes, the PM is told, not only by the clock
    team.onEvent((e) => { try { this.onEvent(e); } catch { /* a board must not break the change */ } });
  }

  private onEvent(e: TeamEvent) {
    if (!e.projectId || !GOAL_EVENTS.test(e.type)) return;
    const pm = this.team.pm(e.projectId); if (!pm) return;
    if (e.actorKind === 'agent' && e.actorId === pm.id) return;   // the PM's own steps: it knows them
    let taskId = e.taskId;
    if (!taskId && e.decisionId) taskId = this.team.db.get<{ taskId: string | null }>('decisions', e.decisionId)?.taskId ?? null;
    if (!taskId) return;
    const t = this.team.db.get<Task>('tasks', taskId); if (!t?.goalId) return;
    const g = this.team.db.get<Goal>('goals', t.goalId); if (!g || g.status !== 'active') return;
    this.team.wake(pm.id, 'goal_changed', { goalId: g.id, what: e.summary }, `goal:${g.id}`);
  }

  list(projectId: string, status?: GoalStatus): Goal[] { return status ? this.team.db.all<Goal>('goals', 'project_id = ? AND status = ? ORDER BY created_at', projectId, status) : this.team.db.all<Goal>('goals', 'project_id = ? ORDER BY created_at', projectId); }
  get(id: string): Goal { const g = this.team.db.get<Goal>('goals', id); if (!g) throw new TeamError(`цель ${id} не найдена`, 404); return g; }
  /** A goal a task of this project may be bound to. */
  ofProject(id: string, projectId: string): Goal { const g = this.get(id); if (g.projectId !== projectId) throw new TeamError(`цель ${id} из другого проекта`); return g; }
  private activeCount(projectId: string): number { return this.team.db.query<{ n: number }>("SELECT COUNT(*) n FROM goals WHERE project_id = ? AND status = 'active'", projectId)[0]!.n; }

  private date(v: string | null | undefined): string | null {
    const d = v?.trim(); if (!d) return null;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw new TeamError('срок цели — дата вида 2026-12-31');
    return d;
  }

  create(input: { projectId: string; title: string; doneCriterion?: string; dueDate?: string | null }, by: Actor): Goal {
    const p = this.team.project(input.projectId); const before = this.activeCount(p.id);
    const g: Goal = { id: newId('goal'), projectId: p.id, title: input.title.trim(), doneCriterion: input.doneCriterion?.trim() ?? '', dueDate: this.date(input.dueDate), status: 'active', layout: null, layoutAt: null, layoutBy: null, createdAt: now(), updatedAt: now() };
    if (!g.title) throw new TeamError('у цели должно быть название');
    this.team.db.insert('goals', g);
    this.team.emit({ type: 'goal.created', projectId: p.id, actor: by, summary: `Цель «${g.title}»${g.dueDate ? ` к ${g.dueDate}` : ''}`, payload: { goalId: g.id } });
    this.syncSchedule(p.id, before);
    return g;
  }

  update(id: string, patch: { title?: string; doneCriterion?: string; dueDate?: string | null; status?: GoalStatus }, by: Actor): Goal {
    const g = this.get(id); const before = this.activeCount(g.projectId);
    if (patch.status !== undefined && !GOAL_STATUSES.includes(patch.status)) throw new TeamError(`статус цели: ${GOAL_STATUSES.join(', ')}`);
    if (patch.title !== undefined && !patch.title.trim()) throw new TeamError('у цели должно быть название');
    const next = { title: patch.title?.trim(), doneCriterion: patch.doneCriterion?.trim(), dueDate: patch.dueDate === undefined ? undefined : this.date(patch.dueDate), status: patch.status };
    this.team.db.update('goals', g.id, { ...next, updatedAt: now() });
    const what = patch.status && patch.status !== g.status ? { active: 'снова в работе', achieved: 'достигнута', dropped: 'снята' }[patch.status] : 'изменена';
    this.team.emit({ type: 'goal.updated', projectId: g.projectId, actor: by, summary: `Цель «${next.title ?? g.title}» ${what}`, payload: { goalId: g.id, ...patch } });
    this.syncSchedule(g.projectId, before);
    return this.get(g.id);
  }

  /**
   * The PM's goal-refresh schedule follows the number of active goals: it appears with the first one and stops with
   * the last. Between those it is left alone, so whatever the owner changed in it by hand stays.
   */
  private syncSchedule(projectId: string, before: number) {
    const after = this.activeCount(projectId);
    if ((before > 0) === (after > 0)) return;
    const pm = this.team.pm(projectId); if (!pm) return;
    const s = this.team.db.one<Schedule>('schedules', 'project_id = ? AND agent_id = ? AND title = ?', projectId, pm.id, GOAL_SCHEDULE_TITLE);
    // a new one is a watcher of the goal boards: the PM is woken when a board changed, not every time; older ones stay as they are
    if (after > 0 && !s) this.team.schedules.create({ agentId: pm.id, title: GOAL_SCHEDULE_TITLE, text: GOAL_SCHEDULE_TEXT, everyMinutes: 90, minMinutes: 30, hours: '09:00-19:00', days: [1, 2, 3, 4, 5], sources: [{ kind: 'goals' }] }, new Date(), SYSTEM);
    else if (s && s.enabled !== after > 0) this.team.schedules.update(s.id, { enabled: after > 0 }, new Date(), SYSTEM);
  }

  /** The goal a task works towards: its own, else the nearest parent's. */
  goalOf(t: Task): string | null {
    for (let cur: Task | undefined = t, i = 0; cur && i < 50; i++) { if (cur.goalId) return cur.goalId; cur = cur.parentId ? this.team.db.get<Task>('tasks', cur.parentId) : undefined; }
    return null;
  }
  /** The goals of many tasks at once, from the tasks themselves: for a page that has read them already. */
  goalsOf(list: Task[]): Map<string, string | null> { const tasks = new Map(list.map((t) => [t.id, t])); return new Map(list.map((t) => [t.id, this.goalIn(t, tasks)])); }
  private goalIn(t: Task, tasks: Map<string, Task>): string | null {
    for (let cur: Task | undefined = t, i = 0; cur && i < 50; i++) { if (cur.goalId) return cur.goalId; cur = cur.parentId ? tasks.get(cur.parentId) : undefined; }
    return null;
  }
  /** The goal's tasks, the oldest first (`tasks` comes in the order they were made); with `all`, also those no longer needed. */
  private tasksIn(goalId: string, tasks: Map<string, Task>, all = false): Task[] {
    return [...tasks.values()].filter((t) => (all || !hidden(t)) && this.goalIn(t, tasks) === goalId).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  private scope(projectId: string): Scope {
    const { db } = this.team;
    // in the order they were made: tasks made within one millisecond keep it
    // a raw row carries no pause: it is laid over from one read of the project's pauses
    const pauses = this.team.pauses.activeByTask(projectId);
    const tasks = new Map(db.all<Task>('tasks', 'project_id = ? ORDER BY rowid', projectId).map((t) => [t.id, this.team.pauses.overlay(t, pauses.get(t.id))]));
    const deps = new Map<string, string[]>();
    for (const r of db.query<{ task_id: string; depends_on: string }>('SELECT d.task_id, d.depends_on FROM task_deps d JOIN tasks t ON t.id = d.task_id LEFT JOIN tasks dt ON dt.id = d.depends_on WHERE t.project_id = ? ORDER BY dt.rowid', projectId)) deps.set(r.task_id, [...deps.get(r.task_id) ?? [], r.depends_on]);
    return {
      tasks, deps, pauses,
      decisions: new Map(db.all<Decision>('decisions', 'project_id = ? ORDER BY created_at', projectId).map((d) => [d.id, d])),
      pending: db.all<Message>('messages', "project_id = ? AND status = 'pending_approval' ORDER BY created_at", projectId),
      // a question or a decision package that went out and has had no answer in its thread since
      waiting: db.all<Message>('messages', "project_id = ? AND direction = 'out' AND status = 'sent' AND kind IN ('question','decision_package') AND persona_id IS NOT NULL AND settled IS NULL AND NOT EXISTS (SELECT 1 FROM messages r WHERE r.direction = 'in' AND r.thread_id = messages.thread_id AND r.created_at > messages.sent_at) ORDER BY sent_at", projectId),
      gaps: db.all<Gap>('gaps', "project_id = ? AND status = 'open' ORDER BY created_at", projectId),
      packaged: new Set(db.all<Package>('packages', "project_id = ? AND status = 'open'", projectId).flatMap((p) => p.taskIds)),
      names: new Map(db.all<Persona>('personas').map((p) => [p.id, p.name])),
      aliases: new Map(db.all<Agent>('agents', 'project_id = ?', projectId).map((a) => [a.id, a.alias])),
    };
  }

  // ------------------------------------------------------------------ layout
  /** The PM hands in the whole layout. Every task in it must be the goal's, and in one place only. */
  setLayout(goalId: string, input: unknown, by: Actor): Goal {
    const g = this.get(goalId);
    const layout = layoutSchema.parse(input) as GoalLayout;
    const tasks = new Map(this.team.db.all<Task>('tasks', 'project_id = ?', g.projectId).map((t) => [t.id, t]));
    const mine = new Set(this.tasksIn(g.id, tasks, true).map((t) => t.id));
    const seen = new Set<string>(); const external = new Set<string>(); const holds: string[] = [];
    const place = (id: string) => {
      if (!mine.has(id)) throw new TeamError(`задача ${id} не относится к цели «${g.title}»: сначала привяжи её к цели (goal_id в task_update)`);
      if (seen.has(id)) throw new TeamError(`задача ${id} стоит в раскладке дважды: у задачи одно место`);
      seen.add(id);
    };
    for (const tr of layout.tracks) for (const it of tr.items) {
      if (it.kind === 'task') { checkLabel(it.label); place(it.taskId); continue; }
      if (it.kind === 'external') {
        checkLabel(it.label);
        if (external.has(it.id)) throw new TeamError(`внешняя работа ${it.id} названа дважды: у каждой свой id`);
        external.add(it.id); if (it.holds) holds.push(it.holds); continue;
      }
      if (it.label) checkLabel(it.label);
      const owner = it.ref.type === 'decision' ? this.team.db.get<Decision>('decisions', it.ref.id)?.projectId : this.team.db.get<Message>('messages', it.ref.id)?.projectId;
      if (owner !== g.projectId) throw new TeamError(`${it.ref.type === 'decision' ? 'решение' : 'сообщение'} ${it.ref.id} не найдено в этом проекте`);
      holds.push(it.holds);
    }
    for (const a of layout.assembly) { checkLabel(a.label); place(a.taskId); }
    for (const h of holds) if (!seen.has(h)) throw new TeamError(`holds: задачи ${h} нет в раскладке, а держать можно только задачу из неё`);
    this.team.db.update('goals', g.id, { layout, layoutAt: now(), layoutBy: by.kind === 'agent' ? by.id ?? 'agent' : by.kind, updatedAt: now() });
    this.team.emit({ type: 'goal.layout', projectId: g.projectId, actor: by, summary: `Раскладка цели «${g.title}»: треков ${layout.tracks.length}, сборочных ${layout.assembly.length}`, payload: { goalId: g.id } });
    return this.get(g.id);
  }

  /**
   * The layout the widget is drawn from: the PM's, without the tasks that left the goal, and with the goal's tasks it
   * does not name yet placed by their dependencies.
   */
  private effective(g: Goal, s: Scope, tasks: Task[]): GoalLayout {
    const ids = new Set(tasks.map((t) => t.id)); const placed = new Set<string>();
    const stored = g.layout ?? { tracks: [], assembly: [] };
    const take = (id: string) => { if (!ids.has(id) || placed.has(id)) return false; placed.add(id); return true; };
    const tracks = stored.tracks.map((tr) => ({ title: tr.title, items: tr.items.filter((it) => (it.kind === 'task' ? take(it.taskId) : it.kind === 'blocker' ? ids.has(it.holds) : true)) }));
    const assembly = stored.assembly.filter((a) => take(a.taskId));
    this.autoLayout(tasks.filter((t) => !placed.has(t.id)), tracks, assembly, s.deps, ids);
    return { tracks: tracks.filter((tr) => tr.items.length), assembly };
  }

  /**
   * Places tasks by their dependencies, in their order: a chain is a track; a task that waits on two tracks or more
   * goes to the assembly; anything else starts a track of its own.
   */
  private autoLayout(missing: Task[], tracks: GoalLayout['tracks'], assembly: GoalLayout['assembly'], deps: Map<string, string[]>, ids: Set<string>) {
    const where = new Map<string, number | 'assembly'>();
    tracks.forEach((tr, i) => tr.items.forEach((it) => { if (it.kind === 'task') where.set(it.taskId, i); }));
    for (const a of assembly) where.set(a.taskId, 'assembly');
    const left = new Map(missing.map((t) => [t.id, t])); const order: Task[] = []; const seen = new Set<string>();
    const visit = (t: Task) => { if (seen.has(t.id)) return; seen.add(t.id); for (const d of deps.get(t.id) ?? []) { const x = left.get(d); if (x) visit(x); } order.push(t); };
    missing.forEach(visit);
    for (const t of order) {
      const ds = (deps.get(t.id) ?? []).filter((d) => ids.has(d));
      const at = new Set(ds.map((d) => where.get(d)).filter((x) => x !== undefined));
      const item = { kind: 'task' as const, taskId: t.id, label: shortLabel(t.title) };
      if (at.has('assembly') || at.size >= 2) { assembly.push({ taskId: t.id, label: item.label }); where.set(t.id, 'assembly'); continue; }
      if (at.size === 1) {
        const i = [...at][0] as number; const last = [...tracks[i]!.items].reverse().find((it): it is Extract<GoalLayoutItem, { kind: 'task' }> => it.kind === 'task');
        if (last && ds.includes(last.taskId)) { tracks[i]!.items.push(item); where.set(t.id, i); continue; }
      }
      tracks.push({ items: [item] }); where.set(t.id, tracks.length - 1);
    }
  }

  // ------------------------------------------------------------------ blockers
  private holdsOf(m: Message, s: Scope): string | null { return m.taskId ?? (m.decisionId ? s.decisions.get(m.decisionId)?.taskId ?? null : null); }
  private decisionBlocker(d: Decision, holds: string): WidgetBlocker {
    const owner = d.status === 'candidate' || d.decider?.kind === 'owner';
    return { kind: 'blocker', type: 'decision', holds, owner, label: d.title, decisionId: d.id, href: `#decision/${d.id}`, note: d.postponedAt ? 'отложено тобой' : d.status === 'candidate' ? 'ждёт классификации' : owner ? 'решаешь ты' : null };
  }
  private approvalBlocker(m: Message, holds: string, s: Scope): WidgetBlocker {
    const to = m.personaId ? s.names.get(m.personaId) ?? '' : m.action?.type === 'tracker_update' ? `трекер ${m.action.key}` : m.action?.type === 'tracker_create' ? `трекер ${m.action.project}, новая задача` : m.kind === 'read' ? 'чтение Slack' : m.action?.type === 'outside_call' ? `коннектор ${m.action.server} / ${m.action.tool}` : 'канал';
    return { kind: 'blocker', type: 'approval', holds, owner: true, label: `сообщение → ${to}`, messageId: m.id, text: m.draftText, to };
  }
  private replyBlocker(m: Message, holds: string, s: Scope): WidgetBlocker {
    const who = s.names.get(m.personaId ?? '') ?? '';
    return { kind: 'blocker', type: 'reply', holds, owner: false, label: `ждём ответа: ${who}`, messageId: m.id, text: m.finalText ?? m.draftText, who, since: m.sentAt, href: m.threadId ? `#thread/${m.threadId}` : undefined, canReply: m.channel === 'mock' };
  }

  /** What holds the goal's tasks, each with the task it holds. */
  private blockers(s: Scope, ids: Set<string>, order: string[], full: boolean): WidgetBlocker[] {
    const out: WidgetBlocker[] = [];
    for (const d of s.decisions.values()) if (d.taskId && ids.has(d.taskId) && (d.status === 'candidate' || (d.status === 'awaiting' && d.decider?.kind === 'owner'))) out.push(this.decisionBlocker(d, d.taskId));
    for (const m of s.pending) {
      // a package for the testers names no task: it holds the goal's finished tasks gathered into a package not sent yet
      const holds = this.holdsOf(m, s) ?? (m.kind === 'qa_handoff' ? order.find((id) => s.tasks.get(id)?.status === 'verify' && s.packaged.has(id)) ?? null : null);
      if (holds && ids.has(holds)) out.push(this.approvalBlocker(m, holds, s));
    }
    for (const m of s.waiting) {
      const d = m.decisionId ? s.decisions.get(m.decisionId) : undefined;
      if (d && (d.status === 'resolved' || d.status === 'cancelled')) continue;
      const holds = this.holdsOf(m, s); if (holds && ids.has(holds) && s.tasks.get(holds)?.status !== 'done') out.push(this.replyBlocker(m, holds, s));
    }
    for (const id of order) if (s.tasks.get(id)?.status === 'blocked') out.push({ kind: 'blocker', type: 'blocked', holds: id, owner: false, label: 'заблокирована', note: full ? this.blockNote(id) : null });
    for (const g of s.gaps) if (g.taskId && ids.has(g.taskId)) out.push({ kind: 'blocker', type: 'gap', holds: g.taskId, owner: true, label: g.what, needed: g.needed, gapId: g.id });
    return out;
  }
  /** Why the task is blocked: the note of the change that blocked it. */
  private blockNote(taskId: string): string | null {
    const e = this.team.db.one<{ payload: { note?: string } }>('events', "task_id = ? AND type = 'task.status' AND json_extract(payload, '$.to') = 'blocked' ORDER BY id DESC", taskId);
    return e?.payload.note ?? null;
  }
  /** A blocker the PM pinned to a place in a track: shown there while it still holds anything. */
  private pinned(ref: { type: 'decision' | 'message'; id: string }, holds: string, s: Scope): WidgetBlocker | null {
    if (ref.type === 'decision') { const d = s.decisions.get(ref.id); return d && (d.status === 'candidate' || d.status === 'awaiting') ? this.decisionBlocker(d, holds) : null; }
    const p = s.pending.find((m) => m.id === ref.id); if (p) return this.approvalBlocker(p, holds, s);
    // an answer no longer holds a task that is already done
    const w = s.waiting.find((m) => m.id === ref.id); return w && s.tasks.get(holds)?.status !== 'done' ? this.replyBlocker(w, holds, s) : null;
  }

  // ------------------------------------------------------------------ the widget
  widget(goalId: string): GoalWidget { const g = this.get(goalId); return this.build(g, this.scope(g.projectId), true); }
  /** The counters of every goal of a project, from one read of the project. */
  summaries(projectId: string): Map<string, GoalCounts> {
    const goals = this.list(projectId); if (!goals.length) return new Map();
    const s = this.scope(projectId);
    return new Map(goals.map((g) => [g.id, this.build(g, s, false).counts]));
  }

  private build(g: Goal, s: Scope, full: boolean): GoalWidget {
    const tasks = this.tasksIn(g.id, s.tasks); const ids = new Set(tasks.map((t) => t.id));
    const layout = this.effective(g, s, tasks);
    const labels = new Map<string, string>();
    for (const tr of layout.tracks) for (const it of tr.items) if (it.kind === 'task') labels.set(it.taskId, it.label);
    for (const a of layout.assembly) labels.set(a.taskId, a.label);
    const refOf = (b: WidgetBlocker) => (b.type === 'decision' ? `decision:${b.decisionId}` : b.type === 'approval' || b.type === 'reply' ? `message:${b.messageId}` : null);
    const pins = new Set(layout.tracks.flatMap((tr) => tr.items.flatMap((it) => (it.kind === 'blocker' ? [`${it.ref.type}:${it.ref.id}`] : []))));
    const before = new Map<string, WidgetBlocker[]>();
    for (const b of this.blockers(s, ids, [...labels.keys()], full)) { const r = refOf(b); if (r && pins.has(r)) continue; before.set(b.holds!, [...before.get(b.holds!) ?? [], b]); }
    const task = (id: string, label: string): WidgetTask => {
      const t = s.tasks.get(id)!;
      return { kind: 'task', taskId: id, label, title: t.title, description: t.description.length > 600 ? `${t.description.slice(0, 600)}…` : t.description, state: widgetState(t), assignee: t.assigneeId ? s.aliases.get(t.assigneeId) ?? null : null, paused: t.pausedReason, pause: (() => { const p = s.pauses.get(id); return p ? { id: p.id, since: p.pausedAt, reviewOn: p.reviewOn } : null; })(), href: `#task/${id}` };
    };
    const tracks = layout.tracks.map((tr) => {
      const items: WidgetItem[] = [];
      for (const it of tr.items) {
        if (it.kind === 'task') items.push(...before.get(it.taskId) ?? [], task(it.taskId, it.label));
        else if (it.kind === 'external') items.push({ kind: 'blocker', type: 'external', holds: it.holds ?? null, owner: false, label: it.label, who: it.who, note: it.note || null, externalId: it.id, done: it.done });
        else { const b = this.pinned(it.ref, it.holds, s); if (b) items.push(it.label ? { ...b, label: it.label } : b); }
      }
      return { title: tr.title ?? null, items: collapse(items) };
    });
    const assembly = layout.assembly.flatMap((a): (WidgetAssembly | WidgetBlocker)[] => [...before.get(a.taskId) ?? [],
      { ...task(a.taskId, a.label), waits: (s.deps.get(a.taskId) ?? []).filter((d) => ids.has(d) && s.tasks.get(d)!.status !== 'done').map((d) => labels.get(d) ?? shortLabel(s.tasks.get(d)!.title)) }]);
    const all = [...tracks.flatMap((tr) => tr.items), ...assembly];
    const blockers = all.filter((x): x is WidgetBlocker => x.kind === 'blocker' && !x.done);
    return {
      goal: { id: g.id, projectId: g.projectId, title: g.title, doneCriterion: g.doneCriterion, dueDate: g.dueDate, status: g.status, layoutAt: g.layoutAt, layoutBy: g.layoutBy },
      tracks, assembly,
      counts: { accepted: tasks.filter((t) => t.status === 'done').length, total: tasks.length, blockers: blockers.length, owner: blockers.filter((b) => b.owner).length },
    };
  }
}

/** Two or more accepted tasks in a row fold into one line «✓ N». */
function collapse(items: WidgetItem[]): WidgetItem[] {
  const out: WidgetItem[] = []; let run: WidgetTask[] = [];
  const flush = () => { if (run.length >= 2) out.push({ kind: 'accepted_run', count: run.length, items: run }); else out.push(...run); run = []; };
  for (const it of items) { if (it.kind === 'task' && it.state === 'accepted') run.push(it); else { flush(); out.push(it); } }
  flush();
  return out;
}
