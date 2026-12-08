import { newId, now } from './db.js';
import { OWNER, SYSTEM, TeamError, type Actor, type Team } from './team.js';
import type { Schedule, Task } from './types.js';

/**
 * Work that comes round by the clock. An agent sleeps until an event wakes it, so the clock is one more source of
 * events: when a schedule is due, its agent is woken with the assignment the owner wrote. Times are local to the
 * machine the service runs on.
 */
export interface ScheduleInput { agentId: string; title: string; text: string; at?: string | null; days?: number[] | null; everyMinutes?: number | null; minMinutes?: number | null; hours?: string | null }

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

  create(input: ScheduleInput, at = new Date(), actor: Actor = OWNER): Schedule {
    const agent = this.team.agent(input.agentId);
    const spec = { at: input.at?.trim() || null, days: input.days?.length ? [...new Set(input.days)].sort() : null, everyMinutes: input.everyMinutes ?? null, hours: input.hours?.replace(/\s+/g, '') || null, minMinutes: input.minMinutes ?? null, paceMinutes: input.minMinutes ? input.everyMinutes ?? null : null };
    this.check(spec);
    if (!input.title.trim() || !input.text.trim()) throw new TeamError('у расписания должны быть название и поручение');
    const s: Schedule = { id: newId('sch'), projectId: agent.projectId, agentId: agent.id, title: input.title.trim(), text: input.text.trim(), ...spec, once: false, enabled: true, lastRunAt: null, nextRunAt: nextRun(spec, at).toISOString(), createdAt: now() };
    this.team.db.insert('schedules', s);
    this.team.emit({ type: 'schedule.created', projectId: s.projectId, actor, summary: `Расписание для ${agent.alias}: «${s.title}», ${this.describe(s)}`, payload: { scheduleId: s.id } });
    return s;
  }

  /** A reminder an agent sets for itself: one wake-up at the given moment, with the text of what to do then. */
  remind(agentId: string, when: Date, title: string, text: string, at = new Date()): Schedule {
    const agent = this.team.agent(agentId);
    if (Number.isNaN(when.getTime())) throw new TeamError('время напоминания не разобрано: укажи дату и время, например 2026-12-03T09:00');
    if (when.getTime() <= at.getTime()) throw new TeamError('время напоминания уже прошло');
    if (!title.trim() || !text.trim()) throw new TeamError('у напоминания должны быть название и текст');
    const s: Schedule = { id: newId('sch'), projectId: agent.projectId, agentId: agent.id, title: title.trim(), text: text.trim(), at: null, days: null, everyMinutes: null, hours: null, minMinutes: null, paceMinutes: null, once: true, enabled: true, lastRunAt: null, nextRunAt: when.toISOString(), createdAt: now() };
    this.team.db.insert('schedules', s);
    this.team.emit({ type: 'schedule.created', projectId: s.projectId, actor: { kind: 'agent', id: agent.id }, summary: `Напоминание для ${agent.alias}: «${s.title}», ${this.describe(s)}`, payload: { scheduleId: s.id } });
    return s;
  }

  update(id: string, patch: Partial<Pick<Schedule, 'title' | 'text' | 'at' | 'days' | 'everyMinutes' | 'minMinutes' | 'hours' | 'enabled'>>, at = new Date(), actor: Actor = OWNER): Schedule {
    const s = this.get(id);
    if (typeof patch.hours === 'string') patch = { ...patch, hours: patch.hours.replace(/\s+/g, '') || null };
    const next = { ...s, ...patch, days: patch.days === undefined ? s.days : patch.days?.length ? [...new Set(patch.days)].sort() : null };
    // naming one kind of timing switches the schedule to it
    if (patch.at && patch.everyMinutes === undefined) next.everyMinutes = null;
    if (patch.everyMinutes && patch.at === undefined) next.at = null;
    if (!next.once) this.check(next);
    if (!next.everyMinutes) next.minMinutes = null;
    if (!next.everyMinutes) next.hours = null;
    // a newly set pace starts at the slow end: it speeds up when a check finds something
    next.paceMinutes = next.minMinutes ? Math.min(Math.max(s.paceMinutes ?? next.everyMinutes!, next.minMinutes), next.everyMinutes!) : null;
    const retimed = patch.at !== undefined || patch.days !== undefined || patch.everyMinutes !== undefined || patch.minMinutes !== undefined || patch.hours !== undefined || (patch.enabled === true && !s.enabled);
    this.team.db.update('schedules', id, { title: next.title.trim(), text: next.text.trim(), at: next.at, days: next.days, everyMinutes: next.everyMinutes, hours: next.hours ?? null, minMinutes: next.minMinutes, paceMinutes: next.paceMinutes, enabled: next.enabled, ...(retimed ? { nextRunAt: nextRun(next, at).toISOString() } : {}) });
    this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor, summary: `Расписание «${next.title}» ${patch.enabled === false ? 'остановлено' : patch.enabled === true && !s.enabled ? 'включено' : 'изменено'}`, payload: { scheduleId: id } });
    return this.get(id);
  }

  remove(id: string) {
    const s = this.get(id);
    this.team.db.run('DELETE FROM schedules WHERE id = ?', id);
    this.team.emit({ type: 'schedule.removed', projectId: s.projectId, actor: OWNER, summary: `Расписание «${s.title}» удалено`, payload: { scheduleId: id } });
  }

  describe(s: Pick<Schedule, 'at' | 'days' | 'everyMinutes'> & Partial<Pick<Schedule, 'minMinutes' | 'paceMinutes' | 'hours' | 'once' | 'nextRunAt'>>): string {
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
