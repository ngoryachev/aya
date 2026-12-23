import { newId, now } from './db.js';
import { OWNER, SYSTEM, TeamError, type Actor, type Team } from './team.js';
import type { Project, Schedule, Task, WatchSource, WatchState } from './types.js';
import { maskSecrets } from './gateway.js';
import { describeSource, ghGraphql, goalsSnapshot, normalizeSource, pollSource, sourceKey, watchSourcesSchema, type WatchIo } from './watch.js';

/**
 * Work that comes round by the clock. An agent sleeps until an event wakes it, so the clock is one more source of
 * events: when a schedule is due, its agent is woken with the assignment the owner wrote. Times are local to the
 * machine the service runs on.
 */
export interface ScheduleInput { agentId: string; title: string; text: string; at?: string | null; days?: number[] | null; everyMinutes?: number | null; minMinutes?: number | null; hours?: string | null; sources?: WatchSource[] | null }

/** How many failures in a row of a watcher's poll make it wake its agent, and how often at most it does so after that. */
export const WATCH_WAKE_AFTER = 3;
export const WATCH_WAKE_EVERY_MS = 24 * 3_600_000;

/** What polling several sources of a watcher gave: snapshots of those that answered, the changes, the failures. */
interface PollAll { state: Record<string, unknown>; changedKeys: Set<string>; changes: string[]; detail: { who: string; text: string }[]; errors: { key: string; label: string; message: string }[] }

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const HOURS = /^([01]?\d|2[0-3]):([0-5]\d)\s*-\s*([01]?\d|2[0-3]):([0-5]\d)$/;

/**
 * Moves a moment into the working time of an interval schedule: the hours of the day and the days of the week it may
 * run in. A moment inside stays; one outside becomes the start of the next window.
 */
export function intoHours(t: Date, hours: string | null | undefined, days: number[] | null | undefined): Date {
  const m = HOURS.exec(hours ?? ''); if (!m && !days?.length) return t;
  const [from, to] = m ? [Number(m[1]) * 60 + Number(m[2]), Number(m[3]) * 60 + Number(m[4])] : [0, 24 * 60];
  for (let d = 0; d <= 8; d++) {
    const day = new Date(t.getFullYear(), t.getMonth(), t.getDate() + d, 0, 0, 0, 0);
    const weekday = day.getDay() === 0 ? 7 : day.getDay();
    if (days?.length && !days.includes(weekday)) continue;
    const start = new Date(day.getTime() + from * 60_000); const end = new Date(day.getTime() + to * 60_000);
    if (d === 0 && t >= start && t < end) return t;
    if (start > t) return start;
  }
  return t;
}

/** The first moment after `from` that fits: every N minutes, or at HH:MM on the given days of the week (1 Monday … 7 Sunday). */
export function nextRun(s: { at: string | null; days: number[] | null; everyMinutes: number | null; minMinutes?: number | null; paceMinutes?: number | null; hours?: string | null }, from: Date): Date {
  if (s.everyMinutes) return intoHours(new Date(from.getTime() + (s.minMinutes ? Math.min(s.paceMinutes ?? s.everyMinutes, s.everyMinutes) : s.everyMinutes) * 60_000), s.hours, s.hours ? s.days : null);
  const m = HHMM.exec(s.at ?? ''); if (!m) throw new TeamError('у расписания нет ни времени, ни интервала');
  for (let d = 0; d <= 7; d++) {
    const t = new Date(from.getFullYear(), from.getMonth(), from.getDate() + d, Number(m[1]), Number(m[2]), 0, 0);
    const weekday = t.getDay() === 0 ? 7 : t.getDay();
    if (t > from && (!s.days?.length || s.days.includes(weekday))) return t;
  }
  throw new TeamError('в расписании не осталось ни одного дня недели');
}

export class Schedules {
  private timer: NodeJS.Timeout | null = null;
  constructor(private team: Team) {}

  list(projectId?: string): Schedule[] { return projectId ? this.team.db.all<Schedule>('schedules', 'project_id = ? ORDER BY created_at', projectId) : this.team.db.all<Schedule>('schedules', '1=1 ORDER BY created_at'); }
  get(id: string): Schedule { const s = this.team.db.get<Schedule>('schedules', id); if (!s) throw new TeamError(`расписание ${id} не найдено`, 404); return s; }

  private check(s: { at: string | null; days: number[] | null; everyMinutes: number | null; minMinutes?: number | null; hours?: string | null }) {
    if (s.hours != null) { const m = HOURS.exec(s.hours); if (!s.everyMinutes) throw new TeamError('рабочие часы задаются только расписанию с интервалом'); if (!m || Number(m[1]) * 60 + Number(m[2]) >= Number(m[3]) * 60 + Number(m[4])) throw new TeamError('рабочие часы задаются как «ЧЧ:ММ-ЧЧ:ММ», начало раньше конца'); }
    if (s.minMinutes != null && (!s.everyMinutes || !Number.isInteger(s.minMinutes) || s.minMinutes < 1 || s.minMinutes >= s.everyMinutes)) throw new TeamError('частые проверки при активности задаются для расписания с интервалом: целое число минут, меньше самого интервала');
    if (!!s.at === !!s.everyMinutes) throw new TeamError('задай одно из двух: время суток (at, «ЧЧ:ММ») или интервал в минутах (everyMinutes)');
    if (s.at && !HHMM.test(s.at)) throw new TeamError('время задаётся как «ЧЧ:ММ»');
    if (s.everyMinutes && (!Number.isInteger(s.everyMinutes) || s.everyMinutes < 5)) throw new TeamError('интервал — целое число минут, не меньше 5');
    if (s.days?.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw new TeamError('дни недели — числа от 1 (понедельник) до 7 (воскресенье)');
  }

  private spec(input: ScheduleInput) {
    const spec = { at: input.at?.trim() || null, days: input.days?.length ? [...new Set(input.days)].sort() : null, everyMinutes: input.everyMinutes ?? null, hours: input.hours?.replace(/\s+/g, '') || null, minMinutes: input.minMinutes ?? null, paceMinutes: input.minMinutes ? input.everyMinutes ?? null : null };
    this.check(spec);
    if (!input.title.trim() || !input.text.trim()) throw new TeamError('у расписания должны быть название и поручение');
    return spec;
  }

  /**
   * A plain routine, or a watcher when it has sources. A watcher created here takes its start at once only from
   * sources aya has itself (goal boards); the others take it at their first poll, which never wakes anybody.
   * `known`: the snapshots its creator already took. A Slack source that needs the owner's yes leaves the watcher off
   * until he gives it.
   */
  create(input: ScheduleInput, at = new Date(), actor: Actor = OWNER, known?: Record<string, unknown>): Schedule {
    const agent = this.team.agent(input.agentId); const project = this.team.project(agent.projectId);
    const spec = this.spec(input);
    const sources = input.sources?.length ? this.checkSources(project, input.sources) : null;
    let state = known ?? null;
    if (sources && !state && sources.every((x) => x.kind === 'goals')) state = { goals: goalsSnapshot(this.team, project.id) };
    const asking = sources ? this.needApproval(project, sources, state ?? {}) : [];
    const s: Schedule = { id: newId('sch'), projectId: agent.projectId, agentId: agent.id, title: input.title.trim(), text: input.text.trim(), ...spec, once: false, enabled: !asking.length, lastRunAt: null, nextRunAt: nextRun(spec, at).toISOString(), createdAt: now(), sources };
    this.team.db.tx(() => {
      this.team.db.insert('schedules', s);
      if (sources && state) this.team.db.insert('watch_state', { scheduleId: s.id, state, checkedAt: at.toISOString(), changedAt: null, polls: 0, quiet: 0, error: null, errorSince: null, errors: 0 } satisfies WatchState);
    });
    this.team.emit({ type: 'schedule.created', projectId: s.projectId, actor, summary: `${sources ? 'Наблюдение' : 'Расписание'} для ${agent.alias}: «${s.title}», ${this.describe(s)}`, payload: { scheduleId: s.id } });
    if (asking.length) this.askWatch(s, asking);
    return s;
  }

  // ------------------------------------------------------------------ watchers
  /** How watchers reach GitHub. Replaced in tests. */
  io: WatchIo = { gh: ghGraphql };
  private inflight = new Map<string, Promise<void>>();

  /** Sources as given by an agent or the owner, checked and written one way, each once. */
  checkSources(project: Project, given: unknown): WatchSource[] {
    const parsed = watchSourcesSchema.safeParse(given);
    if (!parsed.success) throw new TeamError(`источники наблюдения: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'sources'}: ${i.message}`).join('; ')}`);
    const out = new Map<string, WatchSource>();
    for (const raw of parsed.data as WatchSource[]) { const x = normalizeSource(raw); out.set(sourceKey(x), x); }
    for (const x of out.values()) {
      if (x.kind === 'tracker' && !this.team.gateway.tracker.search) throw new TeamError('трекер не умеет искать: наблюдение за ним не подключено');
      if (x.kind === 'tracker' && !x.jql && !x.keys && !project.trackerProject?.trim()) throw new TeamError('у проекта не задана область в трекере: укажи jql или keys');
      if (x.kind === 'slack' && !this.team.gateway.watchChannel()) throw new TeamError('чтение Slack для наблюдения не подключено');
    }
    return [...out.values()];
  }

  /** Slack sources not looked at yet that the owner has to let first. */
  private needApproval(project: Project, sources: WatchSource[], known: Record<string, unknown>) {
    return sources.filter((x): x is Extract<WatchSource, { kind: 'slack' }> => x.kind === 'slack' && !(sourceKey(x) in known) && !this.team.gateway.watchFree(project, x.channel));
  }
  private askWatch(s: Schedule, asking: Extract<WatchSource, { kind: 'slack' }>[]) {
    this.team.gateway.submitWatch({ scheduleId: s.id, agentId: s.agentId, title: s.title, when: this.describe({ ...s, sources: null }), sources: asking });
  }

  /** What a watcher saw last and how its polls go; undefined for a plain routine or one not polled yet. */
  state(id: string): WatchState | undefined { return this.team.db.get<WatchState>('watch_state', id, 'schedule_id'); }
  /** A watcher as the list shows it: its sources and how its checks go, not the snapshot. Null for a plain routine. */
  watchInfo(s: Schedule): { sources: WatchSource[]; checkedAt: string | null; error: string | null; errorSince: string | null; errors: number } | null {
    if (!s.sources?.length) return null;
    const st = this.state(s.id);
    return { sources: s.sources, checkedAt: st?.checkedAt ?? null, error: st?.error ?? null, errorSince: st?.errorSince ?? null, errors: st?.errors ?? 0 };
  }

  /** Looks at these sources; one that fails does not hide what the others found. */
  private async pollAll(s: Pick<Schedule, 'id' | 'agentId' | 'projectId' | 'title'>, sources: WatchSource[], prev: Record<string, unknown>, at: Date): Promise<PollAll> {
    const ctx = { team: this.team, schedule: s, project: this.team.project(s.projectId), io: this.io, at };
    const out: PollAll = { state: {}, changedKeys: new Set(), changes: [], detail: [], errors: [] };
    const res = await Promise.all(sources.map(async (src) => {
      const key = sourceKey(src);
      try { return { key, src, r: await pollSource(ctx, src, prev[key]) }; } catch (e) { return { key, src, e: e instanceof Error ? e.message : String(e) }; }
    }));
    for (const x of res) {
      if ('r' in x && x.r) { out.state[x.key] = x.r.snap; if (x.r.changes.length) out.changedKeys.add(x.key); out.changes.push(...x.r.changes); out.detail.push(...x.r.detail); }
      else out.errors.push({ key: x.key, label: describeSource(x.src), message: (x as { e: string }).e });
    }
    return out;
  }
  private static failure(errors: PollAll['errors']): string { return maskSecrets(errors.map((e) => `${e.label}: ${e.message}`).join('; ')).slice(0, 500); }

  /**
   * A watcher of an agent: a routine with sources. The first look at every source is taken here, before anything is
   * stored: a source that cannot be read is told to the agent at once, and nothing is created.
   */
  async createWatcher(input: ScheduleInput & { sources: WatchSource[] }, at = new Date(), actor: Actor = OWNER): Promise<Schedule> {
    const agent = this.team.agent(input.agentId); const project = this.team.project(agent.projectId);
    this.spec(input);
    const sources = this.checkSources(project, input.sources);
    const asking = new Set(this.needApproval(project, sources, {}).map(sourceKey));
    const first = await this.pollAll({ id: newId('new'), agentId: agent.id, projectId: project.id, title: input.title.trim() }, sources.filter((x) => !asking.has(sourceKey(x))), {}, at);
    if (first.errors.length) throw new TeamError(`первая проверка источников не прошла, наблюдение не создано: ${Schedules.failure(first.errors)}`);
    return this.create({ ...input, sources }, at, actor, first.state);
  }

  /**
   * Gives a routine sources (it becomes a watcher), changes them, or takes them away (null: a plain routine again).
   * The timing and the assignment stay. Snapshots of the sources that are gone are dropped; a new source is looked at
   * here first and only takes its start. A Slack source with a new channel, thread or author needs the owner's yes
   * again, and the watcher waits off until then.
   */
  async watch(id: string, given: WatchSource[] | null, actor: Actor = OWNER, at = new Date()): Promise<Schedule> {
    const s = this.get(id); const project = this.team.project(s.projectId);
    if (s.once) throw new TeamError('напоминание не превратить в наблюдение: оно срабатывает один раз');
    if (!given?.length) return this.setSources(s, null, {}, actor, at);
    const sources = this.checkSources(project, given);
    const known = this.state(s.id)?.state ?? {};
    const asking = new Set(this.needApproval(project, sources, known).map(sourceKey));
    const first = await this.pollAll(s, sources.filter((x) => !(sourceKey(x) in known) && !asking.has(sourceKey(x))), {}, at);
    if (first.errors.length) throw new TeamError(`первая проверка новых источников не прошла, наблюдение не изменено: ${Schedules.failure(first.errors)}`);
    return this.setSources(this.get(id), sources, first.state, actor, at);
  }

  /**
   * Stores the sources of a schedule. Snapshots of the sources that are gone are dropped, `first` holds the start of
   * new ones already taken; a new source without it takes its start at its first poll. Slack sources the owner has to
   * let first switch the watcher off and ask him; once nothing waits for him any more, it is on again.
   */
  private setSources(s: Schedule, given: WatchSource[] | null, first: Record<string, unknown>, actor: Actor, at: Date): Schedule {
    const project = this.team.project(s.projectId);
    if (s.once && given?.length) throw new TeamError('напоминание не превратить в наблюдение: оно срабатывает один раз');
    const old = this.team.gateway.pendingWatch(s.id);
    if (!given?.length) {
      if (!s.sources?.length) return s;
      // a watcher kept off only for the owner's yes comes on again: a plain routine reads nothing outside
      const back = old && !s.enabled ? { enabled: true, nextRunAt: nextRun(s, at).toISOString() } : {};
      this.team.db.tx(() => { this.team.db.update('schedules', s.id, { sources: null, ...back }); this.team.db.run('DELETE FROM watch_state WHERE schedule_id = ?', s.id); });
      if (old) this.team.db.update('messages', old.id, { status: 'rejected', rejectReason: 'Наблюдение снято: дело снова обычное, читать по расписанию не нужно.' });
      this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor, summary: `«${s.title}» снова обычное регулярное дело, без источников`, payload: { scheduleId: s.id } });
      return this.get(s.id);
    }
    const sources = this.checkSources(project, given);
    const keys = new Set(sources.map(sourceKey));
    const st = this.state(s.id);
    const state = Object.fromEntries(Object.entries({ ...(st?.state ?? {}), ...first }).filter(([k]) => keys.has(k)));
    const asking = this.needApproval(project, sources, state);
    // off while the owner has not let the new Slack sources; on again when nothing waits for him any more
    const enabled = asking.length ? false : old && !s.enabled ? true : undefined;
    this.team.db.tx(() => {
      this.team.db.update('schedules', s.id, { sources, ...(enabled !== undefined ? { enabled } : {}), ...(enabled === true ? { nextRunAt: nextRun(s, at).toISOString() } : {}) });
      if (st) this.team.db.update('watch_state', s.id, { state }, 'schedule_id');
      else if (Object.keys(state).length) this.team.db.insert('watch_state', { scheduleId: s.id, state, checkedAt: at.toISOString(), changedAt: null, polls: 0, quiet: 0, error: null, errorSince: null, errors: 0 } satisfies WatchState);
    });
    const next = this.get(s.id);
    if (asking.length) this.askWatch(next, asking);
    else if (old) this.team.db.update('messages', old.id, { status: 'rejected', rejectReason: 'Источники наблюдения изменены: этот запрос больше не нужен.' });
    this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor, summary: `«${s.title}»: ${s.sources?.length ? 'источники наблюдения изменены' : 'теперь наблюдение'} (${sources.map(describeSource).join('; ')})${asking.length ? ', ждёт одобрения чтения Slack' : ''}`, payload: { scheduleId: s.id } });
    return next;
  }

  /** The owner let the watcher read Slack: its new sources take their start and it comes on. */
  async approveWatch(id: string, at = new Date()): Promise<Schedule> {
    const s = this.get(id);
    const known = this.state(id)?.state ?? {};
    const missing = (s.sources ?? []).filter((x) => !(sourceKey(x) in known));
    const first = await this.pollAll(s, missing, {}, at);
    if (first.errors.length) throw new TeamError(`наблюдение не включено, первая проверка не прошла: ${Schedules.failure(first.errors)}`);
    const state = { ...known, ...first.state }; const cur = this.get(id);
    this.team.db.tx(() => {
      this.team.db.update('schedules', id, { enabled: true, nextRunAt: nextRun(cur, at).toISOString() });
      if (this.state(id)) this.team.db.update('watch_state', id, { state }, 'schedule_id');
      else this.team.db.insert('watch_state', { scheduleId: id, state, checkedAt: at.toISOString(), changedAt: null, polls: 0, quiet: 0, error: null, errorSince: null, errors: 0 } satisfies WatchState);
    });
    this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor: OWNER, summary: `Наблюдение «${s.title}» включено: владелец разрешил читать Slack`, payload: { scheduleId: id } });
    return this.get(id);
  }

  /**
   * One poll of a watcher that is due. What changed wakes the agent, with the lines of what changed; if it has not got
   * to the previous news yet, the news is added to that. A quiet poll only moves the timing. A failure keeps the old
   * snapshot, is never taken for quiet, and is told: at once in the log, to the agent when it keeps failing.
   */
  async poll(id: string, at = new Date()): Promise<void> {
    const s = this.team.db.get<Schedule>('schedules', id);
    if (!s?.sources?.length) return;
    const st = this.state(id); const prev = st?.state ?? {};
    // a Slack source the owner has not let it read is never read, whatever switched the watcher on: the watcher goes
    // off and asks him, as when the source was added; nothing is polled, so nothing counts as quiet
    const unlet = this.needApproval(this.team.project(s.projectId), s.sources, prev);
    if (unlet.length) {
      this.team.db.update('schedules', id, { enabled: false });
      this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor: SYSTEM, summary: `Наблюдение «${s.title}» ждёт, пока владелец разрешит читать Slack`, payload: { scheduleId: id } });
      if (!this.team.gateway.pendingWatch(id)) this.askWatch(this.get(id), unlet);
      return;
    }
    const res = await this.pollAll(s, s.sources, prev, at);
    // the watcher may have been changed or removed while its sources were read
    const cur = this.team.db.get<Schedule>('schedules', id);
    if (!cur?.sources?.length) return;
    const keys = new Set(cur.sources.map(sourceKey));
    const latest = this.state(id)?.state ?? prev;
    // switched off while it looked: the sources that changed keep their old snapshot, so the first poll after it is on
    // again still tells the change
    const fresh = cur.enabled ? res.state : Object.fromEntries(Object.entries(res.state).filter(([k]) => !res.changedKeys.has(k)));
    const state = Object.fromEntries(Object.entries({ ...latest, ...fresh }).filter(([k]) => keys.has(k)));
    const changed = res.changes.length > 0; const failed = res.errors.length > 0;
    const was = this.state(id);
    const row = { state, checkedAt: at.toISOString(), polls: (was?.polls ?? 0) + 1, quiet: (was?.quiet ?? 0) + (!changed && !failed ? 1 : 0), ...(changed ? { changedAt: at.toISOString() } : {}) };
    const agent = this.team.agent(cur.agentId);
    if (failed) {
      const error = Schedules.failure(res.errors); const errors = (was?.errors ?? 0) + 1; const since = was?.errorSince ?? at.toISOString();
      this.saveState(id, { ...row, error, errorSince: since, errors });
      if (errors === 1) this.team.emit({ type: 'watch.failed', projectId: cur.projectId, actor: SYSTEM, summary: `Наблюдение «${cur.title}» (${agent.alias}): проверка не прошла: ${error}`, payload: { scheduleId: id, error } });
      if (errors >= WATCH_WAKE_AFTER && this.mayEscalate(id, since, at)) {
        const err = { error, since, errors };
        if (!this.team.wake(agent.id, 'watch', { scheduleId: id, title: cur.title, text: cur.text, ...err }, `sch:${id}`)) this.team.amendQueuedWake(agent.id, 'watch', `sch:${id}`, (p) => ({ ...p, ...err }));
        this.team.emit({ type: 'watch.escalated', projectId: cur.projectId, actor: SYSTEM, summary: `Наблюдение «${cur.title}» не работает ${errors} раз подряд: ${agent.alias} проверит сам`, payload: { scheduleId: id, at: at.toISOString(), errors } });
      }
    } else {
      this.saveState(id, { ...row, error: null, errorSince: null, errors: 0 });
      // a wake about the failure the agent has not got to yet no longer tells it to check by hand
      if (was?.errors) this.team.amendQueuedWake(agent.id, 'watch', `sch:${id}`, ({ error: _e, since: _s, errors: _n, ...p }) => ((p.changes as unknown[] | undefined)?.length || changed ? p : null));
      if (was?.errors) this.team.emit({ type: 'watch.recovered', projectId: cur.projectId, actor: SYSTEM, summary: `Наблюдение «${cur.title}» (${agent.alias}) снова работает после ${was.errors} неудачных проверок`, payload: { scheduleId: id } });
    }
    // switched off while it looked: what it saw is kept, nobody is woken
    if (changed && !cur.enabled) return;
    if (changed) {
      const news = { changes: res.changes, detail: res.detail };
      const woke = this.team.wake(agent.id, 'watch', { scheduleId: id, title: cur.title, text: cur.text, ...news }, `sch:${id}`);
      if (!woke) this.team.amendQueuedWake(agent.id, 'watch', `sch:${id}`, (p) => ({ ...p, title: cur.title, text: cur.text, changes: [...((p.changes as string[] | undefined) ?? []), ...res.changes].slice(-200), detail: [...((p.detail as unknown[] | undefined) ?? []), ...res.detail].slice(-20) }));
      this.team.emit({ type: 'schedule.fired', projectId: cur.projectId, actor: SYSTEM, summary: `Наблюдение «${cur.title}»: ${agent.alias}, изменений ${res.changes.length}${woke ? '' : ' (добавлены к ещё не разобранным)'}`, payload: { scheduleId: id, changes: res.changes.length } });
    } else if (!failed) this.ran(id, false, at);
  }

  private saveState(id: string, row: Partial<WatchState>) {
    if (this.state(id)) this.team.db.update('watch_state', id, row, 'schedule_id');
    else this.team.db.insert('watch_state', { scheduleId: id, state: {}, checkedAt: now(), changedAt: null, polls: 0, quiet: 0, error: null, errorSince: null, errors: 0, ...row });
  }

  /** After the first wake for a failing watcher, the next one comes a day later at the soonest, while it still fails. */
  private mayEscalate(id: string, since: string, at: Date): boolean {
    const last = this.team.db.query<{ at: string | null }>("SELECT json_extract(payload, '$.at') at FROM events WHERE type = 'watch.escalated' AND json_extract(payload, '$.scheduleId') = ? ORDER BY id DESC LIMIT 1", id)[0]?.at;
    return !last || last < since || at.getTime() - Date.parse(last) >= WATCH_WAKE_EVERY_MS;
  }

  /** Waits until the polls under way are over: for tests and for a clean stop. */
  async idle(): Promise<void> { while (this.inflight.size) await Promise.allSettled([...this.inflight.values()]); }
  private startPoll(id: string, at: Date): boolean {
    if (this.inflight.has(id)) return false;
    const p = this.poll(id, at).catch((e) => { console.warn(`[aya] watcher ${id}: ${e instanceof Error ? e.message : String(e)}`); }).finally(() => { this.inflight.delete(id); });
    this.inflight.set(id, p);
    return true;
  }

  /** A reminder an agent sets for itself: one wake-up at the given moment, with the text of what to do then. */
  remind(agentId: string, when: Date, title: string, text: string, at = new Date()): Schedule {
    const agent = this.team.agent(agentId);
    if (Number.isNaN(when.getTime())) throw new TeamError('время напоминания не разобрано: укажи дату и время, например 2026-12-03T09:00');
    if (when.getTime() <= at.getTime()) throw new TeamError('время напоминания уже прошло');
    if (!title.trim() || !text.trim()) throw new TeamError('у напоминания должны быть название и текст');
    const s: Schedule = { id: newId('sch'), projectId: agent.projectId, agentId: agent.id, title: title.trim(), text: text.trim(), at: null, days: null, everyMinutes: null, hours: null, minMinutes: null, paceMinutes: null, once: true, enabled: true, lastRunAt: null, nextRunAt: when.toISOString(), createdAt: now(), sources: null };
    this.team.db.insert('schedules', s);
    this.team.emit({ type: 'schedule.created', projectId: s.projectId, actor: { kind: 'agent', id: agent.id }, summary: `Напоминание для ${agent.alias}: «${s.title}», ${this.describe(s)}`, payload: { scheduleId: s.id } });
    return s;
  }

  /**
   * Changes a schedule. `sources` makes it a watcher, changes its sources or (null) makes it a plain routine again;
   * new sources take their start at their first poll, which wakes nobody (`watch` takes it at once instead).
   */
  update(id: string, input: Partial<Pick<Schedule, 'title' | 'text' | 'at' | 'days' | 'everyMinutes' | 'minMinutes' | 'hours' | 'enabled' | 'sources'>>, at = new Date(), actor: Actor = OWNER): Schedule {
    const { sources, ...patch } = input;
    const s = this.get(id);
    if (patch.enabled === true && !s.enabled && this.team.gateway.pendingWatch(id)) throw new TeamError('наблюдение ждёт, пока владелец разрешит читать Slack: оно включится само после одобрения запроса');
    const next = this.planUpdate(s, patch);
    // switched on, a watcher with a Slack source nobody let it read yet asks the owner again and waits off
    const asking = patch.enabled === true && !s.enabled && s.sources?.length ? this.needApproval(this.team.project(s.projectId), s.sources, this.state(id)?.state ?? {}) : [];
    if (asking.length) next.enabled = false;
    const retimed = patch.at !== undefined || patch.days !== undefined || patch.everyMinutes !== undefined || patch.minMinutes !== undefined || patch.hours !== undefined || (next.enabled && !s.enabled);
    this.team.db.update('schedules', id, { title: next.title.trim(), text: next.text.trim(), at: next.at, days: next.days, everyMinutes: next.everyMinutes, hours: next.hours ?? null, minMinutes: next.minMinutes, paceMinutes: next.paceMinutes, enabled: next.enabled, ...(retimed ? { nextRunAt: nextRun(next, at).toISOString() } : {}) });
    this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor, summary: `Расписание «${next.title}» ${asking.length ? 'ждёт, пока владелец разрешит читать Slack' : patch.enabled === false ? 'остановлено' : patch.enabled === true && !s.enabled ? 'включено' : 'изменено'}`, payload: { scheduleId: id } });
    if (asking.length) this.askWatch(this.get(id), asking);
    // switched off on purpose: a standing read still waiting for the owner would switch it on again when approved;
    // withdrawn, not refused, so the watcher leaves its author's list
    const asked = patch.enabled === false ? this.team.gateway.pendingWatch(id) : undefined;
    if (asked) this.team.db.update('messages', asked.id, { status: 'rejected', rejectReason: 'Наблюдение отключено: читать по расписанию больше не нужно.', settled: 'наблюдение отключено' });
    return sources !== undefined ? this.setSources(this.get(id), sources, {}, actor, at) : this.get(id);
  }

  /** Checks a change of a schedule's timing without storing anything: what `update` would write, or the error it would give. */
  validateUpdate(id: string, patch: Partial<Pick<Schedule, 'title' | 'text' | 'at' | 'days' | 'everyMinutes' | 'minMinutes' | 'hours' | 'enabled'>>): void { this.planUpdate(this.get(id), patch); }

  private planUpdate(s: Schedule, input: Partial<Pick<Schedule, 'title' | 'text' | 'at' | 'days' | 'everyMinutes' | 'minMinutes' | 'hours' | 'enabled'>>): Schedule {
    const patch = typeof input.hours === 'string' ? { ...input, hours: input.hours.replace(/\s+/g, '') || null } : input;
    const next = { ...s, ...patch, days: patch.days === undefined ? s.days : patch.days?.length ? [...new Set(patch.days)].sort() : null };
    // naming one kind of timing switches the schedule to it
    if (patch.at && patch.everyMinutes === undefined) next.everyMinutes = null;
    if (patch.everyMinutes && patch.at === undefined) next.at = null;
    if (!next.once) this.check(next);
    if (!next.everyMinutes) next.minMinutes = null;
    if (!next.everyMinutes) next.hours = null;
    // a newly set pace starts at the slow end: it speeds up when a check finds something
    next.paceMinutes = next.minMinutes ? Math.min(Math.max(s.paceMinutes ?? next.everyMinutes!, next.minMinutes), next.everyMinutes!) : null;
    if (!next.title.trim() || !next.text.trim()) throw new TeamError('у расписания должны быть название и поручение');
    return next;
  }

  remove(id: string) {
    const s = this.get(id);
    const asked = this.team.gateway.pendingWatch(id);
    this.team.db.tx(() => {
      this.team.db.run('DELETE FROM schedules WHERE id = ?', id);
      this.team.db.run('DELETE FROM watch_state WHERE schedule_id = ?', id);
      if (asked) this.team.db.update('messages', asked.id, { status: 'rejected', rejectReason: 'Наблюдение удалено.' });
    });
    this.team.emit({ type: 'schedule.removed', projectId: s.projectId, actor: OWNER, summary: `Расписание «${s.title}» удалено`, payload: { scheduleId: id } });
  }

  describe(s: Pick<Schedule, 'at' | 'days' | 'everyMinutes'> & Partial<Pick<Schedule, 'minMinutes' | 'paceMinutes' | 'hours' | 'once' | 'nextRunAt' | 'sources'>>): string {
    const when = this.when(s);
    return s.sources?.length ? `${when}; наблюдение: ${s.sources.map(describeSource).join('; ')}` : when;
  }
  private when(s: Pick<Schedule, 'at' | 'days' | 'everyMinutes'> & Partial<Pick<Schedule, 'minMinutes' | 'paceMinutes' | 'hours' | 'once' | 'nextRunAt'>>): string {
    if (s.once && s.nextRunAt) return `один раз, ${new Date(s.nextRunAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}`;
    const names = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
    const within = s.hours ? `, только ${s.hours}${s.days?.length ? ` (${s.days.map((d) => names[d - 1]).join(', ')})` : ''}` : '';
    if (s.everyMinutes && s.minMinutes) return `от ${s.minMinutes} до ${s.everyMinutes} мин, сейчас через ${s.paceMinutes ?? s.everyMinutes}${within}`;
    if (s.everyMinutes) return `каждые ${s.everyMinutes} мин${within}`;
    return `${s.days?.length ? s.days.map((d) => names[d - 1]).join(', ') : 'каждый день'} в ${s.at}`;
  }

  /**
   * The check has run: was anything going on? After a find the next check comes soon; after each quiet one the pause
   * doubles, up to the schedule's own interval. Counted from the end of the check, which may take minutes itself.
   */
  ran(id: string, active: boolean, at = new Date()) {
    const s = this.team.db.get<Schedule>('schedules', id);
    if (!s?.minMinutes || !s.everyMinutes) return;
    const pace = active ? s.minMinutes : Math.min((s.paceMinutes ?? s.everyMinutes) * 2, s.everyMinutes);
    this.team.db.update('schedules', s.id, { paceMinutes: pace, ...(s.enabled ? { nextRunAt: intoHours(new Date(at.getTime() + pace * 60_000), s.hours, s.hours ? s.days : null).toISOString() } : {}) });
    if (pace !== s.paceMinutes) this.team.emit({ type: 'schedule.paced', projectId: s.projectId, actor: SYSTEM, summary: `«${s.title}»: ${active ? 'есть движение' : 'тихо'}, следующая проверка через ${pace} мин`, payload: { scheduleId: s.id, pace, active } });
  }

  /**
   * Wakes the agents whose schedules are due. A run missed while the service was down happens once, not once per
   * missed slot; a paused project keeps its schedules waiting.
   */
  tick(at = new Date()): number {
    let n = 0;
    for (const s of this.team.db.all<Schedule>('schedules', 'enabled = 1 AND next_run_at <= ?', at.toISOString())) {
      if (this.team.project(s.projectId).status !== 'active') continue;
      const agent = this.team.agent(s.agentId);
      if (s.once && this.overtaken(s)) {
        this.team.db.update('schedules', s.id, { lastRunAt: at.toISOString(), enabled: false });
        this.team.emit({ type: 'schedule.dropped', projectId: s.projectId, actor: SYSTEM, summary: `«${s.title}» (${agent.alias}) снято без срабатывания: все задачи из напоминания уже закрыты`, payload: { scheduleId: s.id } });
        continue;
      }
      this.team.db.update('schedules', s.id, s.once ? { lastRunAt: at.toISOString(), enabled: false } : { lastRunAt: at.toISOString(), nextRunAt: nextRun(s, at).toISOString() });
      // a watcher: its code looks first, the agent is woken only if something changed
      if (s.sources?.length && !s.once) { this.startPoll(s.id, at); continue; }
      // an agent that has not got to the previous run yet is not given the same assignment twice
      if (!this.team.wake(agent.id, 'schedule', { scheduleId: s.id, title: s.title, text: s.text }, `sch:${s.id}`)) continue;
      this.team.emit({ type: 'schedule.fired', projectId: s.projectId, actor: SYSTEM, summary: `По расписанию «${s.title}»: ${agent.alias}`, payload: { scheduleId: s.id } });
      n++;
    }
    return n;
  }

  /**
   * A reminder about tasks that have all been closed since it was set: nobody is left to act on it. Its author may
   * have forgotten it, and nobody else can switch it off.
   */
  private overtaken(s: Schedule): boolean {
    const ids = [...new Set(`${s.title}\n${s.text}`.match(/\bt_[a-z0-9]{10}\b/g) ?? [])];
    const tasks = ids.map((id) => this.team.db.get<Task>('tasks', id)).filter((t): t is Task => !!t);
    return tasks.length > 0 && tasks.length === ids.length && tasks.every((t) => t.status === 'done' || t.status === 'obsolete' || t.status === 'cancelled');
  }

  start(everyMs = 30_000) { this.stop(); this.timer = setInterval(() => { try { this.tick(); } catch (e) { console.warn(`[aya] schedules: ${e instanceof Error ? e.message : String(e)}`); } }, everyMs); this.timer.unref(); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
