import { newId, now } from './db.js';
import { SYSTEM, TeamError, type Actor, type Team } from './team.js';
import type { Pause, PauseExtension, PauseSource, PauseView, Task, TeamEvent } from './types.js';

/**
 * The owner's pauses: of a task, or of a ticket of the company tracker in a project. A pause has a reason, since when,
 * a review date and a status; on the review date aya itself (PauseReview, no agent) lists what is due for the owner,
 * who lifts each pause or extends it to a date. With no answer nothing changes and the list comes again the next day.
 *
 * db.get<Task> не содержит паузы, читать через team.task(): a raw row of `tasks` carries no pause (the old column
 * `paused_reason` is a write-only mirror for a rollback); team.task(), team.tasks() and Pauses.overlay fill it.
 */

// ------------------------------------------------------------------ days, server-local
const DAY = /^\d{4}-\d{2}-\d{2}$/;
/** The server's local day of a moment, `YYYY-MM-DD`. */
export const localDay = (d: Date = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
/** A day `n` days after another. */
export const addDays = (day: string, n: number) => { const [y, m, d] = day.split('-').map(Number) as [number, number, number]; return localDay(new Date(y, m - 1, d + n)); };
/** Whether a string is a real day written `YYYY-MM-DD`. */
export const isDay = (s: unknown): s is string => typeof s === 'string' && DAY.test(s) && addDays(s, 0) === s;

/** How a ticket key is compared and stored: trimmed, upper case. */
export const normKey = (k: string) => k.trim().toUpperCase();
const TICKET_KEY = /^[A-Z][A-Z0-9]*-\d+$/;

/** Days a pause waits for review when nobody named a date; the tracker lookup of the sprint waits this long at most. */
export const DEFAULT_REVIEW_DAYS = 7;
export const LOOKUP_MS = 8_000;

/**
 * A task is free of pauses: no active pause of its own and none of its ticket in its project. For SQL over `tasks`
 * (the alias is the table's name or alias in the query).
 */
export const PAUSE_FREE_SQL = (alias = 'tasks') => `NOT EXISTS (SELECT 1 FROM pauses ps WHERE ps.status = 'active' AND ps.project_id = ${alias}.project_id AND (ps.task_id = ${alias}.id OR (ps.tracker_key IS NOT NULL AND ps.tracker_key = upper(trim(${alias}.external_key)))))`;

const byOf = (a: Actor): string => (a.kind === 'agent' && a.id ? `agent:${a.id}` : a.kind === 'persona' && a.id ? `persona:${a.id}` : a.kind === 'system' ? 'system' : 'owner');
/** The order of the review message and of its buttons: the oldest pause first. Stable: nothing in it changes with an answer. */
const reviewOrder = (a: Pause, b: Pause) => a.pausedAt.localeCompare(b.pausedAt) || a.id.localeCompare(b.id);

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const t = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: нет ответа за ${Math.round(ms / 1000)} с`)), ms); timer.unref?.(); });
  return Promise.race([p, t]).finally(() => clearTimeout(timer));
}

export class Pauses {
  /** How long the tracker may take over a sprint or the news of a ticket. */
  lookupMs = LOOKUP_MS;
  constructor(private team: Team) {}

  // ------------------------------------------------------------------ reads
  get(id: string): Pause { const p = this.team.db.get<Pause>('pauses', id); if (!p) throw new TeamError(`пауза ${id} не найдена`, 404); return p; }
  private ownActive(taskId: string): Pause | undefined { return this.team.db.one<Pause>('pauses', "task_id = ? AND status = 'active'", taskId); }
  private ticketActive(projectId: string, key: string): Pause | undefined { return this.team.db.one<Pause>('pauses', "project_id = ? AND tracker_key = ? AND status = 'active'", projectId, normKey(key)); }

  /** The active pause that covers a task: its own, else the one of its ticket in its project. */
  forTask(t: Pick<Task, 'id' | 'projectId' | 'externalKey'>): Pause | undefined {
    return this.ownActive(t.id) ?? (t.externalKey?.trim() ? this.ticketActive(t.projectId, t.externalKey) : undefined);
  }
  /** Every task of a project that a pause covers, with that pause: one read for a whole page. */
  activeByTask(projectId: string): Map<string, Pause> {
    const { db } = this.team;
    const active = db.all<Pause>('pauses', "project_id = ? AND status = 'active'", projectId);
    const out = new Map<string, Pause>(); if (!active.length) return out;
    const tickets = new Map(active.filter((p) => p.trackerKey).map((p) => [p.trackerKey!, p]));
    if (tickets.size) for (const r of db.query<{ id: string; k: string }>("SELECT id, upper(trim(external_key)) k FROM tasks WHERE project_id = ? AND external_key IS NOT NULL AND trim(external_key) <> ''", projectId)) { const p = tickets.get(r.k); if (p) out.set(r.id, p); }
    for (const p of active) if (p.taskId) out.set(p.taskId, p);   // the task's own pause wins
    return out;
  }
  /** A task as read from its row, with the pause that covers it. */
  overlay<T extends Task>(t: T, pause: Pause | undefined = this.forTask(t)): T { return { ...t, pausedReason: pause?.reason ?? null }; }
  overlayAll(projectId: string, list: Task[]): Task[] { const m = this.activeByTask(projectId); return list.map((t) => this.overlay(t, m.get(t.id))); }

  /** The tasks of a project a ticket pause covers. */
  ticketTasks(projectId: string, key: string): { id: string; title: string }[] {
    return this.team.db.query<{ id: string; title: string }>('SELECT id, title FROM tasks WHERE project_id = ? AND upper(trim(external_key)) = ? ORDER BY rowid', projectId, normKey(key));
  }

  // ------------------------------------------------------------------ dates
  /** A review date the owner named: a real day, not before today. */
  checkDay(v: string, today = localDay()): string {
    const d = v.trim();
    if (!isDay(d)) throw new TeamError('дата пересмотра паузы: ГГГГ-ММ-ДД');
    if (d < today) throw new TeamError(`дата пересмотра паузы не может быть раньше сегодняшней (${today})`);
    return d;
  }
  /**
   * The review date when the owner named none: today + 7, or the end of the ticket's active sprint when that comes
   * earlier (never before today). Any failure of the tracker (no sprint, no field, an error, a timeout, no sprints at
   * all) is +7 without an error.
   */
  async defaultReviewOn(key: string | null, today = localDay()): Promise<{ on: string; source: PauseSource }> {
    const week = addDays(today, DEFAULT_REVIEW_DAYS);
    const tracker = this.team.gateway.tracker;
    if (!key?.trim() || !tracker.activeSprintEnd) return { on: week, source: 'default' };
    try {
      const end = await withTimeout(tracker.activeSprintEnd(normKey(key)), this.lookupMs, 'трекер');
      if (!end || Number.isNaN(Date.parse(end))) return { on: week, source: 'default' };
      const day = localDay(new Date(end)); const on = day < today ? today : day;
      return on < week ? { on, source: 'sprint' } : { on: week, source: 'default' };
    } catch { return { on: week, source: 'default' }; }
  }

  // ------------------------------------------------------------------ writes
  /** Keeps the old column in step with the task's own active pause, for a rollback; nothing reads it. */
  private mirror(taskId: string) {
    this.team.db.update('tasks', taskId, { pausedReason: this.ownActive(taskId)?.reason ?? null, updatedAt: now() });
  }

  private writeExtension(p: Pause, to: string, by: Actor) {
    if (to === p.reviewOn) return false;
    const x: PauseExtension = { id: newId('px'), pauseId: p.id, fromOn: p.reviewOn, toOn: to, extendedBy: byOf(by), at: now() };
    this.team.db.tx(() => { this.team.db.insert('pause_extensions', x); this.team.db.update('pauses', p.id, { reviewOn: to }); });
    const t = p.taskId ? this.team.db.get<{ title: string }>('tasks', p.taskId) : undefined;
    this.team.emit({ type: 'pause.extended', projectId: p.projectId, actor: by, taskId: p.taskId, summary: `${p.taskId ? `«${t?.title ?? p.taskId}»` : `Тикет ${p.trackerKey}`}: пересмотр паузы перенесён с ${p.reviewOn} на ${to}`, payload: { pauseId: p.id, from: p.reviewOn, to, ...(p.trackerKey ? { trackerKey: p.trackerKey } : {}) } });
    return true;
  }

  /**
   * The pause of a task: a reason sets it (a new one, or the reason of the active one changed in place), an empty
   * reason lifts every pause that covers the task (its own and its ticket's). The same reason again changes nothing,
   * unless a new review date comes with it. Synchronous: without a date it is today + 7, the tracker is not asked.
   */
  setTask(taskId: string, reason: string | null, by: Actor, reviewOn?: string | null, given?: { on: string; source: PauseSource }): Task {
    const t = this.team.task(taskId); const next = reason?.trim() || null;
    if (!next) { this.liftCovering(t, by); return this.team.task(t.id); }
    const today = localDay();
    const named = reviewOn?.trim() ? this.checkDay(reviewOn, today) : null;
    const own = this.ownActive(t.id);
    if (own) {
      if (own.reason !== next) {
        this.team.db.update('pauses', own.id, { reason: next });
        this.mirror(t.id);
        const after = this.get(own.id);
        this.team.emit({ type: 'task.paused', projectId: t.projectId, actor: by, taskId: t.id, summary: `«${t.title}» на паузе: ${next.slice(0, 200)}`, payload: { reason: next, pauseId: own.id, reviewOn: after.reviewOn, reviewSource: after.reviewSource } });
      }
      if (named) this.writeExtension(this.get(own.id), named, by);
      return this.team.task(t.id);
    }
    // the same reason the task's ticket is paused for, with no date: it is paused already, as before nothing changes
    if (!named && t.externalKey?.trim() && this.ticketActive(t.projectId, t.externalKey)?.reason === next) return this.team.task(t.id);
    const when = named ? { on: named, source: 'owner' as const } : given ?? { on: addDays(today, DEFAULT_REVIEW_DAYS), source: 'default' as const };
    const p: Pause = { id: newId('ps'), projectId: t.projectId, taskId: t.id, trackerKey: null, reason: next, pausedBy: byOf(by), pausedAt: now(), reviewOn: when.on, reviewSource: when.source, status: 'active', liftedAt: null, liftedBy: null, lastRemindedOn: null };
    this.team.db.insert('pauses', p);
    this.mirror(t.id);
    this.team.emit({ type: 'task.paused', projectId: t.projectId, actor: by, taskId: t.id, summary: `«${t.title}» на паузе: ${next.slice(0, 200)}`, payload: { reason: next, pauseId: p.id, reviewOn: p.reviewOn, reviewSource: p.reviewSource } });
    return this.team.task(t.id);
  }

  /** The same as setTask, but a new pause on a task with a ticket key asks the tracker for the sprint's end. */
  async pauseTask(taskId: string, reason: string | null, by: Actor, reviewOn?: string | null): Promise<Task> {
    const t = this.team.task(taskId); const next = reason?.trim() || null;
    let given: { on: string; source: PauseSource } | undefined;
    if (next && !reviewOn?.trim() && !this.ownActive(t.id) && t.externalKey?.trim()) given = await this.defaultReviewOn(t.externalKey);
    return this.setTask(t.id, next, by, reviewOn, given);
  }

  /**
   * The pause of a tracker ticket in a project: every task of the project with that key is paused with it. A second
   * pause of the same ticket changes the active one in place. `created`: whether a new pause was made.
   */
  setTicket(projectId: string, key: string, reason: string, by: Actor, reviewOn?: string | null, given?: { on: string; source: PauseSource }): { pause: Pause; created: boolean; changed: boolean } {
    const project = this.team.project(projectId); const k = normKey(key); const why = reason.trim();
    if (!TICKET_KEY.test(k)) throw new TeamError(`«${key.trim()}» не похоже на ключ тикета (например DEMO-1)`);
    if (!why) throw new TeamError('нужна причина паузы');
    const today = localDay(); const named = reviewOn?.trim() ? this.checkDay(reviewOn, today) : null;
    const before = this.ticketActive(project.id, k);
    const tasks = this.ticketTasks(project.id, k);
    if (before) {
      let changed = false;
      if (before.reason !== why) {
        changed = true;
        this.team.db.update('pauses', before.id, { reason: why });
        const after = this.get(before.id);
        this.team.emit({ type: 'ticket.paused', projectId: project.id, actor: by, summary: `Тикет ${k} на паузе: ${why.slice(0, 200)}`, payload: { pauseId: before.id, trackerKey: k, reason: why, reviewOn: after.reviewOn, reviewSource: after.reviewSource } });
      }
      if (named && this.writeExtension(this.get(before.id), named, by)) changed = true;
      return { pause: this.get(before.id), created: false, changed };
    }
    const when = named ? { on: named, source: 'owner' as const } : given ?? { on: addDays(today, DEFAULT_REVIEW_DAYS), source: 'default' as const };
    const p: Pause = { id: newId('ps'), projectId: project.id, taskId: null, trackerKey: k, reason: why, pausedBy: byOf(by), pausedAt: now(), reviewOn: when.on, reviewSource: when.source, status: 'active', liftedAt: null, liftedBy: null, lastRemindedOn: null };
    this.team.db.insert('pauses', p);
    this.team.emit({ type: 'ticket.paused', projectId: project.id, actor: by, summary: `Тикет ${k} на паузе: ${why.slice(0, 200)}${tasks.length ? ` (задач с этим ключом: ${tasks.length})` : ''}`, payload: { pauseId: p.id, trackerKey: k, reason: why, reviewOn: p.reviewOn, reviewSource: p.reviewSource } });
    return { pause: p, created: true, changed: true };
  }

  /** The same as setTicket, asking the tracker for the sprint's end when no date is named. */
  async pauseTicket(projectId: string, key: string, reason: string, by: Actor, reviewOn?: string | null): Promise<{ pause: Pause; created: boolean; changed: boolean }> {
    this.team.project(projectId);   // an unknown project is told at once, not after the tracker
    const k = normKey(key);
    let given: { on: string; source: PauseSource } | undefined;
    if (TICKET_KEY.test(k) && reason.trim() && !reviewOn?.trim() && !this.ticketActive(projectId, k)) given = await this.defaultReviewOn(k);
    return this.setTicket(projectId, k, reason, by, reviewOn, given);
  }

  /** Lifts a pause. Not active any more: 409. `via`: the task whose lifting lifted its ticket's pause. */
  lift(id: string, by: Actor, via?: Task): Pause {
    const p = this.get(id);
    if (p.status !== 'active') throw new TeamError('пауза уже снята', 409);
    this.team.db.update('pauses', p.id, { status: 'lifted', liftedAt: now(), liftedBy: byOf(by) });
    if (p.taskId) {
      this.mirror(p.taskId);
      const t = this.team.db.get<{ title: string }>('tasks', p.taskId);
      this.team.emit({ type: 'task.resumed', projectId: p.projectId, actor: by, taskId: p.taskId, summary: `«${t?.title ?? p.taskId}»: пауза снята`, payload: { reason: null, pauseId: p.id, reviewOn: p.reviewOn, reviewSource: p.reviewSource } });
    } else {
      const tasks = this.ticketTasks(p.projectId, p.trackerKey!);
      const freed = tasks.length ? `; разблокированы задачи с этим ключом: ${tasks.map((x) => `«${x.title}»`).join(', ').slice(0, 300)}` : '';
      this.team.emit({ type: 'ticket.resumed', projectId: p.projectId, actor: by, summary: `${via ? `Снимая паузу с «${via.title}»: ` : ''}пауза снята с тикета ${p.trackerKey} целиком${freed}`, payload: { pauseId: p.id, trackerKey: p.trackerKey, reason: null, reviewOn: p.reviewOn, reviewSource: p.reviewSource, taskIds: tasks.map((x) => x.id), ...(via ? { via: via.id } : {}) } });
    }
    return this.get(p.id);
  }

  /** Lifts every pause that covers a task: its own and its ticket's. Returns how many were lifted. */
  liftCovering(t: Task, by: Actor): number {
    let n = 0;
    const own = this.ownActive(t.id); if (own) { this.lift(own.id, by); n++; }
    const ticket = t.externalKey?.trim() ? this.ticketActive(t.projectId, t.externalKey) : undefined;
    if (ticket) { this.lift(ticket.id, by, t); n++; }
    return n;
  }

  /** Moves the review date of an active pause (not before today). Not active: 409. */
  extend(id: string, reviewOn: string, by: Actor): Pause {
    const p = this.get(id);
    if (p.status !== 'active') throw new TeamError('пауза уже снята', 409);
    this.writeExtension(p, this.checkDay(reviewOn), by);
    return this.get(p.id);
  }
  /** Moves the review date of a task's own pause; a task without one has nothing to move. */
  extendTask(taskId: string, reviewOn: string, by: Actor): Pause {
    const t = this.team.task(taskId); const own = this.ownActive(t.id);
    if (!own) throw new TeamError('нужна причина паузы: у задачи нет своей паузы, переносить нечего');
    return this.extend(own.id, reviewOn, by);
  }

  // ------------------------------------------------------------------ views
  list(projectId: string, status: 'active' | 'lifted' | 'all' = 'active', today = localDay()): PauseView[] {
    const where = status === 'all' ? 'project_id = ?' : 'project_id = ? AND status = ?';
    const rows = this.team.db.all<Pause>('pauses', `${where} ORDER BY paused_at DESC LIMIT 500`, ...(status === 'all' ? [projectId] : [projectId, status]));
    const views = rows.map((p) => this.view(p, today));
    return views.sort((a, b) => Number(b.due) - Number(a.due) || (a.status === b.status ? 0 : a.status === 'active' ? -1 : 1) || a.reviewOn.localeCompare(b.reviewOn) || b.pausedAt.localeCompare(a.pausedAt));
  }
  view(p: Pause | string, today = localDay()): PauseView {
    const x = typeof p === 'string' ? this.get(p) : p;
    const extensions = this.team.db.all<PauseExtension>('pause_extensions', 'pause_id = ? ORDER BY at', x.id).map((e) => ({ fromOn: e.fromOn, toOn: e.toOn, by: e.extendedBy, at: e.at }));
    let target: PauseView['target'];
    if (x.taskId) { const t = this.team.db.get<Task>('tasks', x.taskId); target = { kind: 'task', taskId: x.taskId, title: t?.title ?? x.taskId, externalKey: t?.externalKey ?? null }; }
    else target = { kind: 'ticket', key: x.trackerKey!, taskIds: this.ticketTasks(x.projectId, x.trackerKey!).map((t) => t.id) };
    return { id: x.id, projectId: x.projectId, target, reason: x.reason, pausedBy: x.pausedBy, pausedAt: x.pausedAt, reviewOn: x.reviewOn, reviewSource: x.reviewSource, status: x.status, liftedAt: x.liftedAt, liftedBy: x.liftedBy, lastRemindedOn: x.lastRemindedOn, due: x.status === 'active' && x.reviewOn <= today, extensions };
  }
  /** Who paused, as the owner reads it. */
  byName(pausedBy: string): string {
    if (pausedBy === 'owner') return 'владелец';
    if (pausedBy === 'system') return 'система';
    if (pausedBy.startsWith('agent:')) return `агент ${this.team.actorName({ kind: 'agent', id: pausedBy.slice(6) })}`;
    if (pausedBy.startsWith('persona:')) return this.team.actorName({ kind: 'persona', id: pausedBy.slice(8) });
    return pausedBy;
  }
  /** The active pauses of a project due for review on `today`, in the order of the review message. */
  due(projectId: string, today = localDay()): Pause[] {
    return this.team.db.all<Pause>('pauses', "project_id = ? AND status = 'active' AND review_on <= ?", projectId, today).sort(reviewOrder);
  }
}

// ------------------------------------------------------------------ the daily review

/** The setting with the time of day of the review (`HH:MM`, the server's local time). */
export const REVIEW_AT = 'pause.review_at';
export const DEFAULT_REVIEW_AT = '10:00';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
/** At most this many items of one message get buttons; the rest are answered in the console. */
export const MAX_BUTTON_ITEMS = 30;
/** What of a tracker comment goes into the message. */
const COMMENT_CHARS = 200;
/** Events of a task that are no news about it. */
const NOT_NEWS = ['task.paused', 'task.resumed', 'pause.extended', 'task.nudged', 'ticket.paused', 'ticket.resumed', 'pause.review_due'];

const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };
const dayOf = (iso: string) => (Number.isNaN(Date.parse(iso)) ? iso.slice(0, 10) : localDay(new Date(iso)));
const after = (at: string, since: string) => { const a = Date.parse(at); const s = Date.parse(since); return Number.isNaN(a) || Number.isNaN(s) ? at > since : a > s; };

/**
 * The daily review of pauses, plain aya code: once a day at the time the owner set, one `pause.review_due` event per
 * project with every active pause whose review date has come. The owner's notifier delivers it (with buttons where
 * the bot reads presses). With no answer nothing changes: the next day the same pauses are listed again.
 */
export class PauseReview {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  constructor(private team: Team) {}

  at(): string { const v = this.team.db.setting(REVIEW_AT); return v && HHMM.test(v) ? v : DEFAULT_REVIEW_AT; }
  /** Sets the time (`HH:MM`); null returns it to the default. */
  setAt(v: string | null) {
    if (v === null) { this.team.db.run('DELETE FROM settings WHERE key = ?', REVIEW_AT); return; }
    if (!HHMM.test(v)) throw new TeamError('время пересмотра пауз: ЧЧ:ММ');
    this.team.db.setSetting(REVIEW_AT, v);
  }

  /** What happened to a task since its pause began: its events after that, from the log and its archive. */
  private taskNews(taskId: string, since: string): string {
    const { db } = this.team;
    const cols = db.columns('events').join(', '); const skip = NOT_NEWS.map(() => '?').join(',');
    const w = `task_id = ? AND ts > ? AND type NOT IN (${skip})`;
    const params = [taskId, since, ...NOT_NEWS];
    const rows = db.rows<TeamEvent>('events', `SELECT * FROM (SELECT ${cols} FROM main.events WHERE ${w} UNION ALL SELECT ${cols} FROM archive.events WHERE ${w}) ORDER BY id DESC`, ...params, ...params);
    if (!rows.length) return 'ничего';
    const shown = rows.slice(0, 5).map((e) => `${dayOf(e.ts)} ${clip(e.summary, 160)}`);
    return `${shown.join('; ')}${rows.length > 5 ? `; и ещё ${rows.length - 5}` : ''}`;
  }

  /** What happened to a ticket since its pause began, as the tracker tells: comments and status changes after it. */
  private async ticketNews(key: string, since: string, ms: number): Promise<{ title: string | null; news: string }> {
    try {
      const i = await withTimeout(this.team.gateway.tracker.get(key), ms, 'трекер');
      if (!i) return { title: null, news: 'определить не удалось (тикет не найден в трекере)' };
      const comments = i.comments.filter((c) => after(c.at, since));
      const parts: string[] = [];
      if (comments.length) parts.push(`комментарии: ${comments.slice(-5).map((c) => `${dayOf(c.at)} ${clip(c.author || '?', 60)}: ${clip(c.text, COMMENT_CHARS)}`).join('; ')}${comments.length > 5 ? `; и ещё ${comments.length - 5}` : ''}`);
      if (!i.statusHistory) parts.push(`смены статуса: определить не удалось, сейчас: ${clip(i.status, 60)}`);
      else { const moves = i.statusHistory.filter((h) => after(h.at, since)); if (moves.length) parts.push(`статус: ${moves.map((h) => `${clip(h.from, 40)} → ${clip(h.to, 40)} (${dayOf(h.at)})`).join('; ')}`); }
      return { title: i.title ? clip(i.title, 120) : null, news: parts.length ? parts.join('; ') : 'ничего' };
    } catch (e) {
      return { title: null, news: `определить не удалось (${clip(e instanceof Error ? e.message : String(e), 150)})` };
    }
  }

  /** The text of one project's review message. */
  async text(projectId: string, list: Pause[]): Promise<string> {
    const { team } = this;
    const name = team.db.get<{ name: string }>('projects', projectId)?.name ?? projectId;
    const items: string[] = [];
    for (const [i, p] of list.entries()) {
      const head = `${i + 1}. `; const pad = ' '.repeat(head.length);
      let title: string; let news: string;
      if (p.taskId) {
        const t = team.db.get<Task>('tasks', p.taskId);
        title = `Задача «${clip(t?.title ?? p.taskId, 120)}»${t?.externalKey ? ` (${t.externalKey})` : ''}`;
        news = this.taskNews(p.taskId, p.pausedAt);
      } else {
        const r = await this.ticketNews(p.trackerKey!, p.pausedAt, team.pauses.lookupMs);
        title = `Тикет ${p.trackerKey}${r.title ? ` «${r.title}»` : ''}`;
        news = r.news;
      }
      items.push([`${head}${title}`, `${pad}На паузе с ${dayOf(p.pausedAt)} (${team.pauses.byName(p.pausedBy)}), пересмотр: ${p.reviewOn}`, `${pad}Причина: ${clip(p.reason, 500)}`, `${pad}Что нового с начала паузы: ${news}`].join('\n'));
    }
    return [`aya · ${name}`, `Паузы на пересмотр: ${list.length}. Сегодня срок решить: снять или продлить.`, '', items.join('\n')].join('\n');
  }

  /**
   * Lists the due pauses of every project when it is time: at or after the set time, one message per project a day.
   * Returns how many messages went out.
   */
  async tick(at = new Date()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const { db } = this.team;
      const [h, m] = this.at().split(':').map(Number) as [number, number];
      if (at < new Date(at.getFullYear(), at.getMonth(), at.getDate(), h, m)) return 0;
      const today = localDay(at);
      const rows = db.all<Pause>('pauses', "status = 'active' AND review_on <= ? AND (last_reminded_on IS NULL OR last_reminded_on < ?)", today, today);
      const byProject = new Map<string, Pause[]>();
      for (const p of rows) byProject.set(p.projectId, [...byProject.get(p.projectId) ?? [], p]);
      let n = 0;
      for (const [projectId, list] of byProject) {
        // one message per project a day: a pause that came due after today's message waits for tomorrow's
        if (db.query<{ n: number }>('SELECT COUNT(*) n FROM pauses WHERE project_id = ? AND last_reminded_on = ?', projectId, today)[0]!.n) continue;
        list.sort(reviewOrder);
        let text = await this.text(projectId, list);
        // the pauses may have changed while the tracker was asked
        const still = list.filter((p) => { const x = db.get<Pause>('pauses', p.id); return x?.status === 'active' && x.reviewOn <= today; });
        if (!still.length) continue;
        if (still.length !== list.length) text = await this.text(projectId, still);
        db.tx(() => { for (const p of still) db.update('pauses', p.id, { lastRemindedOn: today }); });
        this.team.emit({ type: 'pause.review_due', projectId, actor: SYSTEM, summary: `Паузы на пересмотр: ${still.length}`, payload: { day: today, pauseIds: still.map((p) => p.id), text } });
        n++;
      }
      return n;
    } finally { this.running = false; }
  }

  start(everyMs = 60_000) {
    this.stop();
    this.timer = setInterval(() => { this.tick().catch((e) => console.warn(`[aya] pause review: ${e instanceof Error ? e.message : String(e)}`)); }, everyMs);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
