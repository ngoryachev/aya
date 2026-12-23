import { TeamError, type Team } from '../team.js';
import { STRICTNESS, type ClassId } from './axes.js';
import { finalVerdict, guardMode } from './hook.js';

/**
 * The guard's day for the PM of each project, at a time the owner sets: how many commands of each class the agents
 * ran, how many the parser could not classify, and what `guard=table` would have stopped; in `table` also the rows
 * that wait for the owner's review and the open cards. Read from `guard_checks` alone, no model call.
 */

/** The setting with the time of day (`HH:MM`, the server's local time) and the one with when it last went out. */
export const DIGEST_AT = 'guard.digest_at';
export const DIGEST_LAST = 'guard.digest_last';
/** The server's local day the digest last went out (`YYYY-MM-DD`): once a day, even if the time is moved later. */
export const DIGEST_DAY = 'guard.digest_day';
export const DEFAULT_DIGEST_AT = '19:00';
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** The same rule as the console's "for review": level 2 on the final row of a command, not looked at yet. */
const PENDING_REVIEW = 'level = 2 AND reviewed_at IS NULL AND NOT EXISTS (SELECT 1 FROM guard_checks m WHERE m.check_id = guard_checks.id)';

export class GuardDigest {
  private timer: NodeJS.Timeout | null = null;
  constructor(private team: Team) {}

  /** The time of day the digest goes out. */
  at(): string { const v = this.team.db.setting(DIGEST_AT); return v && HHMM.test(v) ? v : DEFAULT_DIGEST_AT; }
  /** Sets the time (`HH:MM`); null returns it to the default. */
  setAt(v: string | null) {
    if (v === null) { this.team.db.run('DELETE FROM settings WHERE key = ?', DIGEST_AT); return; }
    if (!HHMM.test(v)) throw new TeamError('время сводки: ЧЧ:ММ');
    this.team.db.setSetting(DIGEST_AT, v);
  }

  /** The digest of one project for `[since, until)`, or null when there is nothing to tell. */
  text(projectId: string, since: string, until: string): string | null {
    const { db } = this.team;
    const rows = db.query<{ id: string; class: ClassId }>("SELECT id, class FROM guard_checks WHERE project_id = ? AND source = 'parser' AND at >= ? AND at < ? ORDER BY at", projectId, since, until);
    const table = guardMode(db) === 'table';
    const review = table ? db.query<{ n: number }>(`SELECT COUNT(*) n FROM guard_checks WHERE project_id = ? AND ${PENDING_REVIEW}`, projectId)[0]!.n : 0;
    const cards = table ? db.query<{ n: number }>("SELECT COUNT(*) n FROM guard_cards WHERE project_id = ? AND status = 'open'", projectId)[0]!.n : 0;
    if (!rows.length && !review && !cards) return null;
    // a command counts once, by its parser row; whether it ended unknown or at level 1 is the final word on it
    const byClass = new Map<string, number>(); let unknown = 0; const stop = new Map<string, number>();
    for (const r of rows) {
      byClass.set(r.class, (byClass.get(r.class) ?? 0) + 1);
      const f = finalVerdict(db, r.id) ?? { class: r.class, level: null };
      if (f.class === 'unknown') unknown++;
      if (f.level === 1) stop.set(f.class, (stop.get(f.class) ?? 0) + 1);
    }
    const order = (m: Map<string, number>) => [...m.entries()].sort((a, b) => STRICTNESS.indexOf(b[0] as ClassId) - STRICTNESS.indexOf(a[0] as ClassId) || b[1] - a[1]);
    const stopped = [...stop.values()].reduce((a, b) => a + b, 0);
    const lines = [
      `Команд агентов в рабочих копиях: ${rows.length}.`,
      ...(rows.length ? [`По классам (по разбору парсера): ${order(byClass).map(([k, n]) => `${k} ${n}`).join(', ')}.`] : []),
      `Класс не определён в итоге: ${unknown}.`,
      table ? `Уровень 1 в итоге (режим table: остановлены до выполнения, если не было разрешения): ${stopped}${stopped ? ` (${order(stop).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}.`
        : `Таблица остановила бы (уровень 1): ${stopped}${stopped ? ` (${order(stop).map(([k, n]) => `${k} ${n}`).join(', ')})` : ''}; режим current, ничего не останавливалось.`,
      ...(table ? [`Ждут проверки владельцем (уровень 2): ${review}.`, `Открытых карточек: ${cards}.`] : []),
    ];
    return lines.join('\n');
  }

  /**
   * Sends the digest when it is due: once a day, at or after the set time. The window is since the last digest (24 h
   * the first time). Each PM is woken once a day per project. Returns how many were woken.
   */
  tick(at = new Date()): number {
    const { db } = this.team;
    const [h, m] = this.at().split(':').map(Number) as [number, number];
    const due = new Date(at.getFullYear(), at.getMonth(), at.getDate(), h, m);
    if (at < due) return 0;
    const last = db.setting(DIGEST_LAST);
    const today = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`;
    if (db.setting(DIGEST_DAY) === today || (last && last >= due.toISOString())) return 0;
    const until = at.toISOString();
    const since = last ?? new Date(at.getTime() - 86_400_000).toISOString();
    const day = today;
    db.setSetting(DIGEST_LAST, until); db.setSetting(DIGEST_DAY, today);
    let n = 0;
    for (const p of db.query<{ id: string }>('SELECT id FROM projects ORDER BY created_at')) {
      const text = this.text(p.id, since, until);
      const pm = this.team.pm(p.id);
      if (!text || !pm) continue;
      if (this.team.wake(pm.id, 'guard_digest', { text, day }, `guard-digest:${p.id}:${day}`)) n++;
    }
    return n;
  }

  start(everyMs = 60_000) {
    this.stop();
    this.timer = setInterval(() => { try { this.tick(); } catch (e) { console.warn(`[aya] guard digest: ${e instanceof Error ? e.message : String(e)}`); } }, everyMs);
    this.timer.unref();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
