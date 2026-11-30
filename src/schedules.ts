import { newId, now } from './db.js';
import { OWNER, SYSTEM, TeamError, type Team } from './team.js';
import type { Schedule } from './types.js';

/**
 * Work that comes round by the clock. An agent sleeps until an event wakes it, so the clock is one more source of
 * events: when a schedule is due, its agent is woken with the assignment the owner wrote. Times are local to the
 * machine the service runs on.
 */
export interface ScheduleInput { agentId: string; title: string; text: string; at?: string | null; days?: number[] | null; everyMinutes?: number | null }

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/;

/** The first moment after `from` that fits: every N minutes, or at HH:MM on the given days of the week (1 Monday … 7 Sunday). */
export function nextRun(s: { at: string | null; days: number[] | null; everyMinutes: number | null }, from: Date): Date {
  if (s.everyMinutes) return new Date(from.getTime() + s.everyMinutes * 60_000);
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

  private check(s: { at: string | null; days: number[] | null; everyMinutes: number | null }) {
    if (!!s.at === !!s.everyMinutes) throw new TeamError('задай одно из двух: время суток (at, «ЧЧ:ММ») или интервал в минутах (everyMinutes)');
    if (s.at && !HHMM.test(s.at)) throw new TeamError('время задаётся как «ЧЧ:ММ»');
    if (s.everyMinutes && (!Number.isInteger(s.everyMinutes) || s.everyMinutes < 5)) throw new TeamError('интервал — целое число минут, не меньше 5');
    if (s.days?.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw new TeamError('дни недели — числа от 1 (понедельник) до 7 (воскресенье)');
  }

  create(input: ScheduleInput, at = new Date()): Schedule {
    const agent = this.team.agent(input.agentId);
    const spec = { at: input.at?.trim() || null, days: input.days?.length ? [...new Set(input.days)].sort() : null, everyMinutes: input.everyMinutes ?? null };
    this.check(spec);
    if (!input.title.trim() || !input.text.trim()) throw new TeamError('у расписания должны быть название и поручение');
    const s: Schedule = { id: newId('sch'), projectId: agent.projectId, agentId: agent.id, title: input.title.trim(), text: input.text.trim(), ...spec, enabled: true, lastRunAt: null, nextRunAt: nextRun(spec, at).toISOString(), createdAt: now() };
    this.team.db.insert('schedules', s);
    this.team.emit({ type: 'schedule.created', projectId: s.projectId, actor: OWNER, summary: `Расписание для ${agent.alias}: «${s.title}», ${this.describe(s)}`, payload: { scheduleId: s.id } });
    return s;
  }

  update(id: string, patch: Partial<Pick<Schedule, 'title' | 'text' | 'at' | 'days' | 'everyMinutes' | 'enabled'>>, at = new Date()): Schedule {
    const s = this.get(id);
    const next = { ...s, ...patch, days: patch.days === undefined ? s.days : patch.days?.length ? [...new Set(patch.days)].sort() : null };
    // naming one kind of timing switches the schedule to it
    if (patch.at && patch.everyMinutes === undefined) next.everyMinutes = null;
    if (patch.everyMinutes && patch.at === undefined) next.at = null;
    this.check(next);
    const retimed = patch.at !== undefined || patch.days !== undefined || patch.everyMinutes !== undefined || (patch.enabled === true && !s.enabled);
    this.team.db.update('schedules', id, { title: next.title.trim(), text: next.text.trim(), at: next.at, days: next.days, everyMinutes: next.everyMinutes, enabled: next.enabled, ...(retimed ? { nextRunAt: nextRun(next, at).toISOString() } : {}) });
    this.team.emit({ type: 'schedule.updated', projectId: s.projectId, actor: OWNER, summary: `Расписание «${next.title}» ${patch.enabled === false ? 'остановлено' : patch.enabled === true && !s.enabled ? 'включено' : 'изменено'}`, payload: { scheduleId: id } });
    return this.get(id);
  }

  remove(id: string) {
    const s = this.get(id);
    this.team.db.run('DELETE FROM schedules WHERE id = ?', id);
    this.team.emit({ type: 'schedule.removed', projectId: s.projectId, actor: OWNER, summary: `Расписание «${s.title}» удалено`, payload: { scheduleId: id } });
  }

  describe(s: Pick<Schedule, 'at' | 'days' | 'everyMinutes'>): string {
    if (s.everyMinutes) return `каждые ${s.everyMinutes} мин`;
    const names = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс'];
    return `${s.days?.length ? s.days.map((d) => names[d - 1]).join(', ') : 'каждый день'} в ${s.at}`;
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
      this.team.db.update('schedules', s.id, { lastRunAt: at.toISOString(), nextRunAt: nextRun(s, at).toISOString() });
      // an agent that has not got to the previous run yet is not given the same assignment twice
      if (!this.team.wake(agent.id, 'schedule', { scheduleId: s.id, title: s.title, text: s.text }, `sch:${s.id}`)) continue;
      this.team.emit({ type: 'schedule.fired', projectId: s.projectId, actor: SYSTEM, summary: `По расписанию «${s.title}»: ${agent.alias}`, payload: { scheduleId: s.id } });
      n++;
    }
    return n;
  }

  start(everyMs = 30_000) { this.stop(); this.timer = setInterval(() => { try { this.tick(); } catch (e) { console.warn(`[aya] schedules: ${e instanceof Error ? e.message : String(e)}`); } }, everyMs); this.timer.unref(); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
