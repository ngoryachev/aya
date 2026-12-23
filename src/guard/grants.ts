import { newId, now } from '../db.js';
import { SYSTEM, TeamError, type Team } from '../team.js';
import { isIrreversible, type ClassId } from './axes.js';
import type { DecideCtx, Grant, GrantLookup } from './decide.js';

/**
 * The owner's grants on a stopped command, kept in `guard_grants`. `once`: this very command (by `callHash` of the
 * masked text) of this agent passes once, within 24 hours. `task`: this agent gets this class until the task is
 * closed (done, cancelled, obsolete), when the grant is revoked.
 */

export type GrantKind = 'once' | 'task';
/** How long a `once` grant waits to be used. */
export const ONCE_TTL_MS = 24 * 3_600_000;
/** A task in these statuses is closed: its grants are revoked and no longer found. */
export const CLOSED_TASK_STATUSES = ['done', 'cancelled', 'obsolete'] as const;

/**
 * Which grants a command of this class may get: only `once` when the final class or the class the service model gave
 * is irreversible, otherwise `once` and `task`. The one rule on this side, for the card's buttons, for issuing and
 * for looking up alike (`decide()` keeps the same rule for what a grant covers).
 */
export function grantKindsFor(c: { klass: ClassId; modelClass?: ClassId | null }): GrantKind[] {
  return isIrreversible(c.klass) || isIrreversible(c.modelClass) ? ['once'] : ['once', 'task'];
}

export interface GrantRow {
  id: string; cardId: string; kind: GrantKind; agentId: string; projectId: string; taskId: string | null; class: ClassId;
  commandHash: string | null; createdAt: string; expiresAt: string | null; usedAt: string | null; usedCheckId: string | null;
  revokedAt: string | null; revokedWhy: string | null;
}
/** What a grant is issued from: the card's facts. */
export interface GrantSource { id: string; agentId: string; projectId: string; taskId: string | null; class: ClassId; modelClass: ClassId | null; commandHash: string }

const toGrant = (r: GrantRow): Grant => ({ kind: r.kind, id: r.id, klass: r.class, agentId: r.agentId, taskId: r.taskId, ...(r.commandHash ? { hash: r.commandHash } : {}) });
const CLOSED = CLOSED_TASK_STATUSES.map((s) => `'${s}'`).join(',');
/** The grant's task, when it has one, is still open (a task that is gone counts as closed). */
const TASK_OPEN = `(g.task_id IS NULL OR EXISTS (SELECT 1 FROM tasks t WHERE t.id = g.task_id AND t.status NOT IN (${CLOSED})))`;

export class GuardGrants implements GrantLookup {
  constructor(private team: Team) {}

  /** A valid grant of this agent that covers the call, `once` first; null when there is none. */
  find(ctx: DecideCtx): Grant | null {
    const { db } = this.team; const at = now();
    const once = db.rows<GrantRow>('guard_grants', `SELECT g.* FROM guard_grants g WHERE g.agent_id = ? AND g.kind = 'once' AND g.command_hash = ? AND g.used_at IS NULL AND g.revoked_at IS NULL AND g.expires_at > ? AND ${TASK_OPEN} ORDER BY g.created_at LIMIT 1`, ctx.agentId, ctx.hash, at)[0];
    if (once) return toGrant(once);
    const modelClass = typeof ctx.modelClass === 'string' ? ctx.modelClass as ClassId : null;
    if (!ctx.taskId || !grantKindsFor({ klass: ctx.klass, modelClass }).includes('task')) return null;
    const task = db.rows<GrantRow>('guard_grants', `SELECT g.* FROM guard_grants g WHERE g.agent_id = ? AND g.kind = 'task' AND g.task_id = ? AND g.class = ? AND g.revoked_at IS NULL AND ${TASK_OPEN} ORDER BY g.created_at LIMIT 1`, ctx.agentId, ctx.taskId, ctx.klass)[0];
    return task ? toGrant(task) : null;
  }

  /** Takes a grant for a check: a `once` grant is used up by the first taker; a `task` grant only has to be valid still. */
  consume(grant: Grant, checkId: string): boolean {
    const { db } = this.team; const at = now();
    if (grant.kind === 'once') {
      return Number(db.run('UPDATE guard_grants SET used_at = ?, used_check_id = ? WHERE id = ? AND kind = \'once\' AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?', at, checkId, grant.id, at).changes) === 1;
    }
    return db.query(`SELECT 1 FROM guard_grants g WHERE g.id = ? AND g.kind = 'task' AND g.revoked_at IS NULL AND ${TASK_OPEN}`, grant.id).length === 1;
  }

  /** A grant from a card. A kind the card's class may not get, or `task` without an open task, is 400. */
  issue(card: GrantSource, kind: GrantKind): GrantRow {
    if (!grantKindsFor({ klass: card.class, modelClass: card.modelClass }).includes(kind)) throw new TeamError(`для класса ${card.class} доступно только «один раз»`);
    if (kind === 'task') {
      if (!card.taskId) throw new TeamError('у этого хода нет задачи: «на задачу» недоступно');
      const t = this.team.db.get<{ status: string }>('tasks', card.taskId);
      if (!t || (CLOSED_TASK_STATUSES as readonly string[]).includes(t.status)) throw new TeamError('задача уже закрыта: «на задачу» недоступно');
    }
    const created = new Date();
    const row: GrantRow = {
      id: newId('gg'), cardId: card.id, kind, agentId: card.agentId, projectId: card.projectId, taskId: card.taskId, class: card.class,
      commandHash: kind === 'once' ? card.commandHash : null, createdAt: created.toISOString(), expiresAt: kind === 'once' ? new Date(created.getTime() + ONCE_TTL_MS).toISOString() : null,
      usedAt: null, usedCheckId: null, revokedAt: null, revokedWhy: null,
    };
    this.team.db.insert('guard_grants', row);
    return row;
  }

  /** The task is closed: its `task` grants go. Returns how many. */
  revokeTask(taskId: string, why = 'задача закрыта'): number {
    const n = Number(this.team.db.run("UPDATE guard_grants SET revoked_at = ?, revoked_why = ? WHERE task_id = ? AND kind = 'task' AND revoked_at IS NULL", now(), why, taskId).changes);
    if (n) {
      const t = this.team.db.get<{ projectId: string; title: string }>('tasks', taskId);
      this.team.emit({ type: 'guard.grants_revoked', projectId: t?.projectId ?? null, actor: SYSTEM, taskId, summary: `Связист: разрешения «на задачу» по «${t?.title ?? taskId}» отозваны (${why})`, payload: { taskId, count: n } });
    }
    return n;
  }

}
