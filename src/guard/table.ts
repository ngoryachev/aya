import { now as nowIso } from '../db.js';
import { OWNER, TeamError, type Team } from '../team.js';
import { byStrictness, CLASSES, isIrreversible, type ClassId, type CompareClasses } from './axes.js';
import type { GuardCheckRow, GuardDecisionValue } from './hook.js';

/**
 * The guard's class table: what the table would decide for a command of a class, run by a role in a project. The
 * rows are the classes of the code; the database keeps only their settings (a level per role name, `allow_always`,
 * a project's own level per role). The hard limits live here, in code, and apply to whatever the database holds.
 *
 * Level 1: a card for every command. Level 2: runs at once, its log row is for review. Level 3: runs at once, a spot
 * check of 2% of the rows (at most 10 a day across the whole aya). With `guard=current` nothing is blocked: the level is
 * only written to the log; with `guard=table` the shell hook acts on it (`decide.ts`).
 */

export type Level = 1 | 2 | 3;
/** The roles the table starts with; a role name that is not in the table gets level 1. */
export const GUARD_ROLES = ['pm', 'techlead', 'developer', 'architect', 'tester'] as const;

/** The levels a class may have, by its hard limits: `local` is always 3, the irreversible classes always 1, `unknown` at most 2. */
export function levelRange(k: ClassId): readonly [Level, Level] {
  if (k === 'local') return [3, 3];
  if (isIrreversible(k)) return [1, 1];
  if (k === 'unknown') return [1, 2];
  return [1, 3];
}
/** A stored level brought within the class's limits. */
export function clampLevel(k: ClassId, level: number): Level {
  const [lo, hi] = levelRange(k);
  return Math.min(hi, Math.max(lo, Math.trunc(Number.isFinite(level) ? level : 1))) as Level;
}
/** Whether `allow_always` may be turned on for a class: never for the irreversible classes, `unknown` and `local` (always 3 anyway). */
export const allowAlwaysAllowed = (k: ClassId): boolean => k !== 'local' && k !== 'unknown' && !isIrreversible(k);

/**
 * The one place of the rule that makes a level out of the settings. `local` is 3 and an irreversible class 1 whatever
 * is stored. `allow_always` makes a row level 3 for every role, but a project can only make it stricter: with a
 * project level set the result is the lower of the two. Otherwise the project's level for the role, else the role's,
 * else 1, brought within the class's limits.
 */
export function effectiveLevel(k: ClassId, s: { role?: number | null; project?: number | null; allowAlways?: boolean }): Level {
  if (k === 'local') return 3;
  if (isIrreversible(k)) return 1;
  if (s.allowAlways && allowAlwaysAllowed(k)) return s.project != null ? clampLevel(k, Math.min(3, s.project)) : 3;
  return clampLevel(k, s.project ?? s.role ?? 1);
}

export type Levels = Readonly<Record<ClassId, Level>>;
/** The levels with nothing stored: every class at 1 within its limits (`local` 3). */
export const DEFAULT_LEVELS: Levels = Object.fromEntries(CLASSES.map((k) => [k, effectiveLevel(k, {})])) as Record<ClassId, Level>;

/**
 * How two classes compare for a role in a project: the lower level is stricter; on a tie an irreversible class is
 * stricter; after that the fixed order `STRICTNESS`. Positive: `a` is stricter.
 */
export function compareByLevels(levels: Levels): CompareClasses {
  return (a, b) => (levels[b] - levels[a]) || (Number(isIrreversible(a)) - Number(isIrreversible(b))) || byStrictness(a, b);
}

/** The spot check: 2% of the level-3 rows, `local` never, at most `cap` a day. Randomness and the day's count are given. */
export function inSample(o: { level: number | null; klass: ClassId; random: number; todayCount: number; rate?: number; cap?: number }): boolean {
  return o.level === 3 && o.klass !== 'local' && o.todayCount < (o.cap ?? SAMPLE_CAP) && o.random < (o.rate ?? SAMPLE_RATE);
}
export const SAMPLE_RATE = 0.02;
export const SAMPLE_CAP = 10;
/** The start of the server's local day `now` falls in, as an ISO instant (comparable with the log's `at`). */
export function localDayStart(now: Date): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
}

const FIXED_WHY: Partial<Record<string, string>> = { local: 'всегда 3: работа в своей копии', irreversible: 'всегда 1: необратимо', unknown: 'не выше 2: класс не определён' };

export class GuardTable {
  constructor(private team: Team) {}

  /** The levels of every class for a role in a project, from one read of each setting. */
  levels(role: string, projectId: string | null): Levels {
    const { db } = this.team;
    const always = new Set(db.query<{ klass: string }>('SELECT klass FROM guard_classes WHERE allow_always = 1').map((r) => r.klass));
    const own = new Map(db.query<{ klass: string; level: number }>('SELECT klass, level FROM guard_levels WHERE role = ?', role).map((r) => [r.klass, r.level]));
    const proj = projectId ? new Map(db.query<{ klass: string; level: number }>('SELECT klass, level FROM guard_project_levels WHERE project_id = ? AND role = ?', projectId, role).map((r) => [r.klass, r.level])) : new Map<string, number>();
    return Object.fromEntries(CLASSES.map((k) => [k, effectiveLevel(k, { role: own.get(k), project: proj.get(k), allowAlways: always.has(k) })])) as Record<ClassId, Level>;
  }
  /** What the table would decide for a command of class `klass` run by `role` in the project. */
  decide(klass: ClassId, role: string, projectId: string | null): Level { return this.levels(role, projectId)[klass]; }
  /** The comparator for a role in a project, from a snapshot of its levels: what `strictest` and the model step use. */
  compareFor(role: string, projectId: string | null): CompareClasses { return compareByLevels(this.levels(role, projectId)); }

  // ------------------------------------------------------------------ settings
  private klass(k: string): ClassId { if (!(CLASSES as readonly string[]).includes(k)) throw new TeamError(`нет такого класса: ${k}`); return k as ClassId; }
  private roleName(role: string): string {
    const r = role.trim();
    if (!r) throw new TeamError('роль не указана');
    if (!(GUARD_ROLES as readonly string[]).includes(r) && !this.team.db.query('SELECT 1 FROM roles WHERE name = ?', r).length) throw new TeamError(`нет такой роли: ${r}`);
    return r;
  }

  /** A role's level of a class; with `projectId`, the project's own (null there returns it to the common level). Out of the class's limits is 400. */
  setLevel(klass: string, role: string, level: number | null, projectId?: string | null) {
    const k = this.klass(klass); const r = this.roleName(role);
    const where = projectId ? ` в проекте «${this.team.project(projectId).name}»` : '';
    if (level === null) {
      if (!projectId) throw new TeamError('общий уровень нельзя убрать: поставь 1');
      this.team.db.run('DELETE FROM guard_project_levels WHERE project_id = ? AND klass = ? AND role = ?', projectId, k, r);
      this.team.emit({ type: 'guard.table.changed', projectId, actor: OWNER, summary: `Таблица классов${where}: ${r} / ${k} → как общая`, payload: { klass: k, role: r, level: null, projectId } });
      return;
    }
    const [lo, hi] = levelRange(k);
    if (!Number.isInteger(level) || level < lo || level > hi) throw new TeamError(lo === hi ? `класс ${k}: уровень всегда ${lo}` : `класс ${k}: уровень от ${lo} до ${hi}`);
    if (projectId) this.team.db.run('INSERT INTO guard_project_levels (project_id, klass, role, level) VALUES (?,?,?,?) ON CONFLICT(project_id, klass, role) DO UPDATE SET level = excluded.level', projectId, k, r, level);
    else this.team.db.run('INSERT INTO guard_levels (klass, role, level) VALUES (?,?,?) ON CONFLICT(klass, role) DO UPDATE SET level = excluded.level', k, r, level);
    this.team.emit({ type: 'guard.table.changed', projectId: projectId ?? null, actor: OWNER, summary: `Таблица классов${where}: ${r} / ${k} → уровень ${level}`, payload: { klass: k, role: r, level, projectId: projectId ?? null } });
  }

  /** `allow_always` of a class: on, the row is level 3 for every role. Not for the irreversible classes, `unknown` and `local`. */
  setAllowAlways(klass: string, on: boolean) {
    const k = this.klass(klass);
    if (on && !allowAlwaysAllowed(k)) throw new TeamError(`для класса ${k} «разрешать всегда» недоступно`);
    this.team.db.run('INSERT INTO guard_classes (klass, allow_always) VALUES (?,?) ON CONFLICT(klass) DO UPDATE SET allow_always = excluded.allow_always', k, on ? 1 : 0);
    this.team.emit({ type: 'guard.table.changed', actor: OWNER, summary: `Таблица классов: ${k} — «разрешать всегда» ${on ? 'включено' : 'выключено'}`, payload: { klass: k, allowAlways: on } });
  }

  /** The table as the console shows it: the rows with their limits, the stored levels, the project's own and what each role gets. */
  view(projectId: string | null) {
    const { db } = this.team;
    const always = new Set(db.query<{ klass: string }>('SELECT klass FROM guard_classes WHERE allow_always = 1').map((r) => r.klass));
    const stored = db.query<{ role: string }>('SELECT DISTINCT role FROM guard_levels').map((r) => r.role);
    const roles = [...new Set<string>([...GUARD_ROLES, ...db.query<{ name: string }>('SELECT name FROM roles ORDER BY name').map((r) => r.name), ...stored])];
    const levels = db.query<{ klass: string; role: string; level: number }>('SELECT klass, role, level FROM guard_levels');
    const projectLevels = projectId ? db.query<{ klass: string; role: string; level: number }>('SELECT klass, role, level FROM guard_project_levels WHERE project_id = ?', projectId) : [];
    const rows = CLASSES.map((k) => {
      const range = levelRange(k);
      return {
        klass: k, range, irreversible: isIrreversible(k), allowAlways: always.has(k) && allowAlwaysAllowed(k), allowAlwaysAllowed: allowAlwaysAllowed(k),
        fixed: range[0] === range[1] || k === 'unknown' ? (FIXED_WHY[isIrreversible(k) ? 'irreversible' : k] ?? null) : null,
      };
    });
    const effective = Object.fromEntries(roles.map((r) => [r, this.levels(r, projectId)]));
    return { projectId, roles, rows, levels, projectLevels, effective, sample: { rate: SAMPLE_RATE, cap: SAMPLE_CAP, today: this.samplesToday() } };
  }

  // ------------------------------------------------------------------ the log
  /** Rows in today's sample (the server's local day), across the whole aya. */
  samplesToday(at = new Date()): number {
    return this.team.db.query<{ n: number }>('SELECT COUNT(*) n FROM guard_checks WHERE sample = 1 AND at >= ?', localDayStart(at))[0]!.n;
  }
  /**
   * Writes a log row with its sample flag. The count and the insert are one synchronous step, so hooks running side by
   * side cannot push the day past the cap.
   */
  record(row: GuardCheckRow, at = new Date()): GuardCheckRow {
    // a hand call that did not run (waits for the owner, refused, hand off) or that the owner approved is no spot check
    const ran = row.outcome == null || row.outcome === 'ok' || row.outcome === 'error';
    const candidate = row.level === 3 && row.class !== 'local' && ran && !row.reviewedBy;
    const sample = candidate && inSample({ level: row.level, klass: row.class, random: this.team.random(), todayCount: this.samplesToday(at) });
    const out = { ...row, sample };
    this.team.db.insert('guard_checks', out);
    return out;
  }
  /**
   * What became of a command in `table`: set once on its parser row, which was written `pending`. Only this column,
   * and only from `pending`: a second call, a model row or a row of `current` (`shadow`) is left as it is.
   */
  setDecision(id: string, value: GuardDecisionValue): boolean {
    return Number(this.team.db.run("UPDATE guard_checks SET decision = ? WHERE id = ? AND decision = 'pending'", value, id).changes) === 1;
  }
  /** The owner looked at a row for review or in the sample (or takes the mark back). */
  markReviewed(id: string, reviewed = true) {
    if (!this.team.db.query('SELECT 1 FROM guard_checks WHERE id = ?', id).length) throw new TeamError('строка журнала не найдена', 404);
    this.team.db.update('guard_checks', id, reviewed ? { reviewedBy: 'owner', reviewedAt: nowIso() } : { reviewedBy: null, reviewedAt: null });
    return this.team.db.query<{ reviewed_by: string | null; reviewed_at: string | null }>('SELECT reviewed_by, reviewed_at FROM guard_checks WHERE id = ?', id).map((r) => ({ id, reviewedBy: r.reviewed_by, reviewedAt: r.reviewed_at }))[0]!;
  }
}
