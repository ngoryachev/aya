import type { SqlValue, WriteInfo } from './db.js';
import type { Team } from './team.js';
import { MEMORY_KEYS } from './memory/settings.js';

/** What the console keeps by id and refetches when it changes. `meta` is everything else the pages show. */
export type ChangeKind = 'task' | 'decision' | 'message' | 'assignment' | 'agent' | 'checkpoint' | 'goal' | 'project' | 'meta';
export interface ChangeItem { kind: ChangeKind; id: string | null; projectId: string | null }
/** One batch of changes as the console gets it over SSE: the process it came from, the revision after it, what changed. */
export interface ChangeBatch { epoch: string; rev: number; items: ChangeItem[] }

/** Tables that are the console's own business but not an entity of their own. */
const META_TABLES = new Set(['personas', 'roles', 'autonomy', 'project_autonomy', 'style_lessons', 'knowledge', 'schedules', 'packages', 'gaps', 'report_settled', 'person_proposals', 'nodes', 'tracker_issues',
  'guard_classes', 'guard_levels', 'guard_project_levels', 'guard_prod_hosts', 'guard_listed_hosts',
  'memory_sections', 'memory_topics', 'memory_rules', 'memory_versions', 'memory_changes']);
/** The guard's class table and hosts: one read of the console, `guard-table`. */
const GUARD_TABLE = new Set(['guard_classes', 'guard_levels', 'guard_project_levels', 'guard_prod_hosts', 'guard_listed_hosts']);
/** Compressed memory: one read per section, `memory`, in the section's project. */
const MEMORY_TABLES = new Set(['memory_sections', 'memory_topics', 'memory_rules', 'memory_versions', 'memory_changes']);
/** The settings of memory compression. */
const MEMORY_SETTINGS = Object.values(MEMORY_KEYS);
/** Settings the owner sees, and what they are to the console. Bot offsets, cursors and the token are nobody's business. */
const SETTINGS: Record<string, ChangeItem['kind'] | undefined> = { memory: 'meta', 'pause.review_at': 'meta', 'assignments.pinned': 'assignment', 'learn.last_run': 'meta', 'learn.last_result': 'meta',
  ...Object.fromEntries(MEMORY_SETTINGS.map((k) => [k, 'meta' as const])) };

/**
 * What the console has to refetch after a write: the entities a row of a table is shown as, with their project.
 * The project is read from the written row, or from the row it belongs to.
 */
export function changeItems(team: Team, w: WriteInfo): ChangeItem[] {
  const { db } = team;
  const col = (name: string): string | null => { const v: SqlValue | undefined = w.cols[name]; return v == null ? null : String(v); };
  const projectOf = (table: string, id: string | null): string | null => {
    if (!id) return null;
    const r = db.query<{ p: string | null }>(`SELECT project_id p FROM ${table} WHERE id = ?`, id)[0];
    return r?.p ?? null;
  };
  const own = (table: string) => col('project_id') ?? projectOf(table, w.id);
  switch (w.table) {
    case 'tasks': return [{ kind: 'task', id: w.id, projectId: own('tasks') }];
    case 'task_deps': { const id = col('task_id'); return [{ kind: 'task', id, projectId: projectOf('tasks', id) }]; }
    case 'decisions': return [{ kind: 'decision', id: w.id, projectId: own('decisions') }];
    case 'messages': return [{ kind: 'message', id: w.id, projectId: own('messages') }];
    case 'read_bodies': { const id = col('message_id'); return [{ kind: 'message', id, projectId: projectOf('messages', id) }]; }
    case 'contacts': { const a = col('agent_id'); const p = col('persona_id'); return [{ kind: 'message', id: a && p ? `contact:${a}:${p}` : null, projectId: projectOf('agents', a) }]; }
    case 'approval_rules': return [{ kind: 'message', id: null, projectId: null }];
    case 'agents': return [{ kind: 'agent', id: w.id, projectId: own('agents') }];
    case 'wakeups': {
      const row = w.id ? db.query<{ agent_id: string; reason: string }>('SELECT agent_id, reason FROM wakeups WHERE id = ?', w.id)[0] : undefined;
      const agentId = col('agent_id') ?? row?.agent_id ?? null; const reason = col('reason') ?? row?.reason ?? null;
      const projectId = projectOf('agents', agentId);
      const out: ChangeItem[] = [{ kind: 'agent', id: agentId, projectId }];
      if (reason === 'owner_note' || (!w.id && !reason)) out.push({ kind: 'assignment', id: w.id, projectId });
      return out;
    }
    case 'agent_runs': {
      const agentId = col('agent_id') ?? (w.id ? db.query<{ a: string }>('SELECT agent_id a FROM agent_runs WHERE id = ?', w.id)[0]?.a ?? null : null);
      return [{ kind: 'agent', id: agentId, projectId: projectOf('agents', agentId) }];
    }
    case 'checkpoints': return [{ kind: 'checkpoint', id: w.id, projectId: own('checkpoints') }];
    case 'goals': return [{ kind: 'goal', id: w.id, projectId: own('goals') }];
    case 'projects': return [{ kind: 'project', id: w.id, projectId: w.id }];
    case 'settings': { const kind = SETTINGS[w.id ?? '']; return kind ? [{ kind, id: kind === 'meta' ? w.id : null, projectId: null }] : []; }
    // the log itself is read through its own stream; only a report of an agent is something the owner acts on
    case 'events': return col('type') === 'agent.report' ? [{ kind: 'meta', id: 'reports', projectId: col('project_id') }] : [];
    // a new row of the check log is read by the page's own polling; only the owner's "reviewed" mark is told at once
    case 'guard_checks': return 'reviewed_at' in w.cols ? [{ kind: 'meta', id: 'guard', projectId: own('guard_checks') }] : [];
    // the cards of stopped commands and the grants on them: one read of the console, `guard-cards` (not META_TABLES:
    // their id is fixed and their project is read from the row)
    case 'guard_cards': case 'guard_grants': return [{ kind: 'meta', id: 'guard-cards', projectId: own(w.table) }];
    // the owner's pauses: the list of the project (`pauses`), and the tasks a pause covers (its own, or its ticket's)
    case 'pauses': case 'pause_extensions': {
      const pauseId = w.table === 'pauses' ? w.id : col('pause_id');
      const row = pauseId ? db.query<{ project_id: string; task_id: string | null; tracker_key: string | null }>('SELECT project_id, task_id, tracker_key FROM pauses WHERE id = ?', pauseId)[0] : undefined;
      const projectId = row?.project_id ?? col('project_id');
      const out: ChangeItem[] = [{ kind: 'meta', id: 'pauses', projectId }];
      if (row?.task_id) out.push({ kind: 'task', id: row.task_id, projectId });
      if (row?.tracker_key && projectId) for (const t of db.query<{ id: string }>('SELECT id FROM tasks WHERE project_id = ? AND upper(trim(external_key)) = ?', projectId, row.tracker_key)) out.push({ kind: 'task', id: t.id, projectId });
      return out;
    }
    default: {
      if (!META_TABLES.has(w.table)) return [];
      if (MEMORY_TABLES.has(w.table)) {
        // the section is in the row, or in the row the statement names by id
        let scope = col('scope'); let owner = col('owner_id');
        if ((!scope || !owner) && w.id) { const r = db.query<{ scope: string; owner_id: string }>(`SELECT scope, owner_id FROM ${w.table} WHERE id = ?`, w.id)[0]; scope = r?.scope ?? null; owner = r?.owner_id ?? null; }
        return [{ kind: 'meta', id: 'memory', projectId: scope === 'project' ? owner : owner ? projectOf('agents', owner) : null }];
      }
      const hasProject = ['schedules', 'packages', 'gaps', 'person_proposals', 'knowledge', 'project_autonomy', 'guard_project_levels', 'guard_prod_hosts', 'guard_listed_hosts'].includes(w.table);
      const projectId = w.table === 'report_settled' ? (db.query<{ p: string | null }>('SELECT project_id p FROM events WHERE id = ?', col('event_id'))[0]?.p ?? null)
        : hasProject ? (w.table === 'project_autonomy' ? col('project_id') : own(w.table)) : null;
      return [{ kind: 'meta', id: w.table === 'project_autonomy' || w.table === 'autonomy' ? 'autonomy' : GUARD_TABLE.has(w.table) ? 'guard-table' : w.id, projectId }];
    }
  }
}

/**
 * Collects what the writes changed and hands it out in batches, one every `intervalMs` at most: a burst of writes is
 * one batch, an item changed twice in it is in it once. `rev` grows by one for every change the console is told
 * about, so a client that comes back with an older number knows it missed something.
 */
export class Changes {
  rev = 0;
  readonly epoch: string;
  private pending = new Map<string, ChangeItem>();
  private timer: NodeJS.Timeout | null = null;
  private listeners = new Set<(b: ChangeBatch) => void>();
  private off: () => void;
  constructor(private team: Team, private intervalMs = 250) {
    this.epoch = team.db.epoch;
    this.off = team.db.onWrite((w) => this.record(w));
  }
  private record(w: WriteInfo) {
    const items = changeItems(this.team, w);
    if (!items.length) return;
    for (const it of items) { this.rev++; this.pending.set(`${it.kind}|${it.id}|${it.projectId}`, it); }
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), this.intervalMs); this.timer.unref?.(); }
  }
  /** Sends what has piled up. */
  flush() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.pending.size) return;
    const batch: ChangeBatch = { epoch: this.epoch, rev: this.rev, items: [...this.pending.values()] };
    this.pending.clear();
    for (const l of this.listeners) { try { l(batch); } catch { /* one broken stream must not stop the others */ } }
  }
  on(l: (b: ChangeBatch) => void): () => void { this.listeners.add(l); return () => { this.listeners.delete(l); }; }
  /** Where the stream stands: sent first on every connection. */
  hello() { return { epoch: this.epoch, rev: this.rev }; }
  stop() { this.off(); if (this.timer) clearTimeout(this.timer); this.listeners.clear(); }
}

/**
 * The tables each read of the console is built from. Its ETag is the epoch with the number of writes to these
 * tables: nothing written there, nothing to send again.
 */
export const DEPS = {
  meta: ['projects', 'roles', 'personas', 'agents', 'nodes'],
  summary: ['projects', 'tasks', 'task_deps', 'pauses', 'decisions', 'messages', 'contacts', 'agents', 'agent_runs', 'wakeups', 'checkpoints', 'goals', 'gaps', 'report_settled', 'events:owner', 'events:report', 'person_proposals', 'packages', 'autonomy', 'project_autonomy', 'roles'],
  tasks: ['tasks', 'task_deps', 'goals', 'checkpoints', 'agents', 'decisions', 'messages', 'pauses', 'pause_extensions'],
  pauses: ['pauses', 'pause_extensions', 'tasks', 'settings:pause.review_at'],
  checkpoints: ['checkpoints'],
  decisions: ['decisions', 'tasks', 'agents', 'autonomy', 'project_autonomy', 'roles'],
  messages: ['messages', 'contacts', 'approval_rules', 'agents', 'read_bodies'],
  inbox: ['decisions', 'messages', 'tasks', 'projects', 'person_proposals', 'contacts', 'agents', 'personas', 'roles', 'gaps', 'report_settled', 'events:report', 'wakeups', 'agent_runs', 'settings:assignments.pinned'],
  assignments: ['wakeups', 'agent_runs', 'agents', 'projects', 'roles', 'settings:assignments.pinned'],
  agents: ['agents', 'wakeups', 'agent_runs', 'roles'],
  memory: ['projects', 'settings:memory', 'agents', 'roles'],
  lessons: ['style_lessons'],
  autonomy: ['decisions', 'agents', 'roles', 'autonomy', 'project_autonomy'],
  knowledge: ['knowledge', 'settings:learn.last_run', 'settings:learn.last_result', 'projects', 'roles'],
  world: ['messages', 'decisions', 'tracker_issues', 'personas'],
  packages: ['packages', 'tasks'],
  schedules: ['schedules', 'agents', 'watch_state'],
  guard: ['guard_checks', 'agents', 'roles'],
  guardTable: ['guard_classes', 'guard_levels', 'guard_project_levels', 'guard_prod_hosts', 'guard_listed_hosts', 'guard_checks', 'roles', 'projects', 'settings:guard.digest_at'],
  guardCards: ['guard_cards', 'guard_grants', 'agents', 'tasks', 'guard_classes'],
  memoryState: ['memory_sections', 'memory_topics', 'memory_rules', 'memory_versions', 'memory_changes', 'projects', 'agents', 'settings:quota.hold', ...MEMORY_SETTINGS.map((k) => `settings:${k}` as const)],
  memoryReport: ['memory_sections', 'memory_topics', 'memory_rules', 'memory_versions', 'projects', 'agents', ...MEMORY_SETTINGS.map((k) => `settings:${k}` as const)],
} as const satisfies Record<string, readonly string[]>;

/** What was answered to an action, kept so that the same request sent again is answered the same way and not done twice. */
export interface StoredResponse { status: number; contentType: string | null; body: ArrayBuffer }

/**
 * Answers to actions by the client's request id, for ten minutes. A phone that lost the connection on the way back
 * sends the same request again with the same id: it gets the first answer, and the action is not repeated. A request
 * that comes while the first one is still running waits for it.
 */
export class Idempotency {
  private done = new Map<string, { at: number; res: StoredResponse }>();
  private running = new Map<string, Promise<StoredResponse | null>>();
  constructor(private ttlMs = 10 * 60_000, private clock: () => number = Date.now) {}
  /**
   * Checks and takes a request id in one step, so two copies arriving together cannot both run: either the answer to
   * wait for (stored, or of the copy that is running), or `finish` to call with this run's answer.
   */
  enter(key: string): { wait: Promise<StoredResponse | null> } | { finish: (res: StoredResponse | null) => void } {
    this.sweep();
    const d = this.done.get(key); if (d) return { wait: Promise.resolve(d.res) };
    const r = this.running.get(key); if (r) return { wait: r };
    let settle!: (r: StoredResponse | null) => void;
    this.running.set(key, new Promise((res) => { settle = res; }));
    return {
      finish: (res) => {
        // what the server failed at may be tried again; any other answer stands
        if (res && res.status < 500) this.done.set(key, { at: this.clock(), res });
        this.running.delete(key); settle(res && res.status < 500 ? res : null);
      },
    };
  }
  private sweep() { const old = this.clock() - this.ttlMs; for (const [k, v] of this.done) if (v.at < old) this.done.delete(k); }
  get size() { return this.done.size; }
}
