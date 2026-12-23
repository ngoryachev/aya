import type { Db, SqlValue } from './db.js';
import type { TeamEvent } from './types.js';

/**
 * Old rows leave the working database for `archive.db` next to it: moved, never deleted, and read back where the
 * history is asked for. What anything still depends on stays: the owner's own actions, a report nobody has dealt
 * with, the log of a task that is not closed, what the learner has not read yet, the owner's assignments.
 */
export const ARCHIVE_POLICY = {
  /** The chatter of agents' turns: tool calls, actions in the working copy, starts and ends of turns. */
  chattyDays: 30,
  /** Any other event. */
  eventDays: 180,
  /** Turns and wakeups of the agents. */
  runDays: 90,
  /** The whole text of a read: its beginning stays with the message. */
  bodyDays: 30,
  /** The guard's check log: nothing depends on a shadow row, the console shows the last month. A model row moves with its parser row. */
  guardDays: 30,
  /** Rejected and superseded versions of compressed memory; the newest few of each section stay whatever their age. */
  memoryVersionDays: 90,
  memoryVersionKeep: 10,
  /** The log of what memory passes removed and merged; an open dispute stays. */
  memoryChangeDays: 180,
};

/** Rows moved per transaction: the server answers between the portions. */
const PORTION = 2000;

export interface ArchiveReport { events: number; agentRuns: number; wakeups: number; readBodies: number; guardChecks: number; memoryVersions: number; memoryChanges: number; ms: number; tables: Record<string, number> }

const ago = (now: number, days: number) => new Date(now - days * 86_400_000).toISOString();

/**
 * The turns that answered the owner's assignments, found once per run into a temporary table: the turn of an
 * assignment is the first turn of its agent that started at or after it. Matched here by a walk over each agent's
 * turns in order, instead of a query per assignment.
 */
export function keepAnswers(db: Db): number {
  const runs = new Map<string, { id: string; at: string }[]>();
  for (const r of db.query<{ id: string; a: string; at: string }>('SELECT id, agent_id a, started_at at FROM main.agent_runs ORDER BY agent_id, started_at')) { const l = runs.get(r.a) ?? []; l.push({ id: r.id, at: r.at }); runs.set(r.a, l); }
  const keep = new Set<string>();
  for (const w of db.query<{ a: string; at: string }>("SELECT agent_id a, started_at at FROM main.wakeups WHERE reason = 'owner_note' AND started_at IS NOT NULL")) {
    const l = runs.get(w.a); if (!l) continue;
    let lo = 0; let hi = l.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (l[mid]!.at < w.at) lo = mid + 1; else hi = mid; }
    // turns that started in the same instant are all kept: which of them the console reads is not certain
    for (let i = lo; i < l.length && l[i]!.at === l[lo]!.at; i++) keep.add(l[i]!.id);
  }
  db.quiet(() => db.tx(() => {
    db.run('CREATE TEMP TABLE IF NOT EXISTS archive_keep_runs (id TEXT PRIMARY KEY)');
    db.run('DELETE FROM temp.archive_keep_runs');
    for (const id of keep) db.run('INSERT INTO temp.archive_keep_runs (id) VALUES (?)', id);
  }));
  return keep.size;
}

/** Which rows of each table the policy lets go, as a WHERE over the main table. Needs `keepAnswers` run first. */
/**
 * `follow`: a column of rows that move together with the rows a portion picks: a row whose `follow` is the key of a
 * picked row goes in the same transaction, whatever its own time.
 */
export interface ArchivePlan { where: string; params: SqlValue[]; key: string; follow?: string }

export function archivable(db: Db, now = Date.now()): Record<'events' | 'agent_runs' | 'wakeups' | 'read_bodies' | 'guard_checks' | 'memory_versions' | 'memory_changes', ArchivePlan> {
  const cursor = Number(db.setting('learn.cursor') ?? 0);
  return {
    events: {
      key: 'id',
      where: `((type IN ('agent.tool', 'agent.action') OR type LIKE 'agent.run\\_%' ESCAPE '\\') AND ts < ? OR ts < ?)
        AND actor_kind != 'owner'
        AND NOT (type = 'agent.report' AND id NOT IN (SELECT event_id FROM report_settled))
        AND NOT (task_id IS NOT NULL AND task_id IN (SELECT id FROM tasks WHERE status NOT IN ('done', 'cancelled', 'obsolete')))
        AND id <= ?`,
      params: [ago(now, ARCHIVE_POLICY.chattyDays), ago(now, ARCHIVE_POLICY.eventDays), cursor],
    },
    // a turn that answered an assignment of the owner is the answer he reads: it stays with the assignment
    agent_runs: { key: 'id', where: "started_at < ? AND status != 'running' AND id NOT IN (SELECT id FROM temp.archive_keep_runs)", params: [ago(now, ARCHIVE_POLICY.runDays)] },
    wakeups: { key: 'id', where: "created_at < ? AND status NOT IN ('queued', 'running') AND reason != 'owner_note'", params: [ago(now, ARCHIVE_POLICY.runDays)] },
    read_bodies: { key: 'message_id', where: 'message_id IN (SELECT id FROM messages WHERE created_at < ?)', params: [ago(now, ARCHIVE_POLICY.bodyDays)] },
    // a model row goes with its parser row in the same transaction, not by its own time, so a pair is never split
    // between the two databases; it is picked by itself only when its parser row is not in the working log at all
    guard_checks: {
      key: 'id', follow: 'check_id',
      where: '(check_id IS NULL AND at < ?) OR (check_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM main.guard_checks p WHERE p.id = guard_checks.check_id))',
      params: [ago(now, ARCHIVE_POLICY.guardDays)],
    },
    // the live and the proposed version stay, and so do the newest versions of each section, of any status
    memory_versions: {
      key: 'id',
      where: `status IN ('rejected', 'superseded') AND created_at < ? AND id NOT IN (
        SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY scope, owner_id ORDER BY created_at DESC, id DESC) n FROM main.memory_versions) WHERE n <= ?)`,
      params: [ago(now, ARCHIVE_POLICY.memoryVersionDays), ARCHIVE_POLICY.memoryVersionKeep],
    },
    // a dispute the owner has not answered yet stays with its topic
    memory_changes: {
      key: 'id',
      where: `created_at < ? AND NOT (kind = 'disputed' AND EXISTS (SELECT 1 FROM main.memory_topics t WHERE t.scope = memory_changes.scope AND t.owner_id = memory_changes.owner_id AND t.slug = memory_changes.topic AND t.disputed IS NOT NULL))`,
      params: [ago(now, ARCHIVE_POLICY.memoryChangeDays)],
    },
  };
}

/**
 * Moves what the policy lets go, table by table and in portions: each portion is copied into the archive and taken
 * out of the working database in one transaction, and the event loop gets its turn between portions. A copy that
 * is already there is kept (a move cut short is finished by the next run). Returns what moved and how long it took.
 */
export async function runArchive(db: Db, now = Date.now(), portion = PORTION): Promise<ArchiveReport> {
  const started = performance.now();
  keepAnswers(db);
  const plan = archivable(db, now);
  const tables: Record<string, number> = {}; const counts: Record<string, number> = {};
  for (const [table, p] of Object.entries(plan)) {
    const t0 = performance.now(); let moved = 0;
    const cols = db.columns(table).join(', ');
    for (;;) {
      const ids = db.query<{ k: SqlValue }>(`SELECT ${p.key} k FROM main.${table} WHERE ${p.where} ORDER BY ${p.key} LIMIT ${portion}`, ...p.params).map((r) => r.k);
      if (!ids.length) break;
      const marks = ids.map(() => '?').join(',');
      const which = p.follow ? `${p.key} IN (${marks}) OR ${p.follow} IN (${marks})` : `${p.key} IN (${marks})`;
      const args = p.follow ? [...ids, ...ids] : ids;
      db.quiet(() => db.tx(() => {
        db.run(`INSERT OR IGNORE INTO archive.${table} (${cols}) SELECT ${cols} FROM main.${table} WHERE ${which}`, ...args);
        moved += Number(db.run(`DELETE FROM main.${table} WHERE ${which}`, ...args).changes);
      }));
      if (ids.length < portion) break;
      await new Promise((r) => setImmediate(r));
    }
    tables[table] = Math.round(performance.now() - t0);
    counts[table] = moved;
  }
  return { events: counts.events ?? 0, agentRuns: counts.agent_runs ?? 0, wakeups: counts.wakeups ?? 0, readBodies: counts.read_bodies ?? 0, guardChecks: counts.guard_checks ?? 0, memoryVersions: counts.memory_versions ?? 0, memoryChanges: counts.memory_changes ?? 0, ms: Math.round(performance.now() - started), tables };
}

/** Runs the archive now and then every `everyMs`. Returns the stop function. */
export function scheduleArchive(db: Db, everyMs = 24 * 3_600_000, log = (r: ArchiveReport) => console.log(`[aya] archive: ${r.events} events, ${r.agentRuns} turns, ${r.wakeups} wakeups, ${r.readBodies} read texts, ${r.guardChecks} guard checks, ${r.memoryVersions} memory versions, ${r.memoryChanges} memory changes moved in ${r.ms} ms`)): () => void {
  let busy = false;
  const pass = () => { if (busy) return; busy = true; void runArchive(db).then(log, (e) => console.warn(`[aya] archive failed: ${e instanceof Error ? e.message : String(e)}`)).finally(() => { busy = false; }); };
  pass();
  const t = setInterval(pass, everyMs); t.unref();
  return () => clearInterval(t);
}

// ------------------------------------------------------------------ reading over the working database and the archive
/** The spend of agents' turns, kept or archived: archiving does not make the team cheaper. */
export function spentByAgent(db: Db, agentIds: string[]): Map<string, number> {
  if (!agentIds.length) return new Map();
  const marks = agentIds.map(() => '?').join(',');
  const rows = db.query<{ a: string; s: number | null }>(`SELECT agent_id a, SUM(cost_usd) s FROM (SELECT agent_id, cost_usd FROM main.agent_runs WHERE agent_id IN (${marks}) UNION ALL SELECT agent_id, cost_usd FROM archive.agent_runs WHERE agent_id IN (${marks})) GROUP BY agent_id`, ...agentIds, ...agentIds);
  return new Map(rows.map((r) => [r.a, r.s ?? 0]));
}
/** What a project's agents have spent, archived turns included. */
export function spentByProject(db: Db, projectId: string): number {
  return db.query<{ s: number | null }>('SELECT SUM(r.cost_usd) s FROM (SELECT agent_id, cost_usd FROM main.agent_runs UNION ALL SELECT agent_id, cost_usd FROM archive.agent_runs) r JOIN agents a ON a.id = r.agent_id WHERE a.project_id = ?', projectId)[0]!.s ?? 0;
}
/** How many times the owner acted in a project, over the working log and the archive. */
export function ownerActions(db: Db, projectId: string): number {
  const where = "project_id = ? AND actor_kind = 'owner' AND type NOT IN ('project.created','agent.created','persona.created')";
  return db.query<{ n: number }>(`SELECT (SELECT COUNT(*) FROM main.events WHERE ${where}) + (SELECT COUNT(*) FROM archive.events WHERE ${where}) n`, projectId, projectId)[0]!.n;
}

/** Events of the log, the archive included: the latest `limit` before `before` (or since `since`), oldest first. */
export function eventsWithArchive(db: Db, opts: { since?: number; before?: number; projectId?: string; taskId?: string; decisionId?: string; limit?: number }): TeamEvent[] {
  const where: string[] = ['id > ?']; const params: SqlValue[] = [opts.since ?? 0];
  if (opts.before) { where.push('id < ?'); params.push(opts.before); }
  if (opts.projectId) { where.push('project_id = ?'); params.push(opts.projectId); }
  if (opts.taskId) { where.push('task_id = ?'); params.push(opts.taskId); }
  if (opts.decisionId) { where.push('decision_id = ?'); params.push(opts.decisionId); }
  const w = where.join(' AND ');
  const limit = Math.min(opts.limit ?? 200, 2000); const cols = db.columns('events').join(', ');
  return db.rows<TeamEvent>('events', `SELECT * FROM (SELECT ${cols} FROM main.events WHERE ${w} UNION ALL SELECT ${cols} FROM archive.events WHERE ${w}) ORDER BY id DESC LIMIT ${limit}`, ...params, ...params).reverse();
}
