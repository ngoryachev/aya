import crypto from 'node:crypto';
import { isIrreversible, type ClassId } from './axes.js';
import type { GuardMode } from './hook.js';
import { mask } from './mask.js';
import type { GuardTable, Level } from './table.js';
import { isPeopleFacing, PEOPLE_REFUSAL } from './people.js';

/**
 * The guard's single decision point: what happens to one outside action of an agent. Every caller (the connector
 * hand's `outside_call`, the texts to people, later the shell hook) asks here, and only here, so the owner's cards of
 * part 4 replace one place: the `ask_owner` answer and the grants it finds.
 *
 * The steps, in order: texts to people always go to the owner; in `current` every outside action goes to the owner;
 * otherwise the class table's level decides; only where the level says "ask the owner" may a grant the owner already
 * gave let the action run. A pure function: the caller spends the grant (`GrantLookup.consume`) in the db.tx that
 * writes the log row, and asks the owner when it cannot.
 */

export type GuardAction = 'run' | 'run_review' | 'ask_owner' | 'refuse';

export type GuardCall =
  /** A shell command (part 4 may route the Bash hook here). */
  | { kind: 'shell'; command: string }
  /** A call of a connector tool through the hand. `readOnly`: the tool's own read-only annotation, when known. */
  | { kind: 'outside_call'; server: string; tool: string; params: unknown; readOnly?: boolean }
  /** A text to people (a message, a reply in a thread, a reaction): never through the table. */
  | { kind: 'people'; messageId: string };

/** Extensible: part 4 adds fields (e.g. stop flags) without changing the signature. */
export interface DecideCtx {
  agentId: string; role: string; projectId: string; taskId: string | null;
  mode: GuardMode; klass: ClassId; call: GuardCall; hash: string;
  [extra: string]: unknown;
}

/** A permission the owner already gave: for the rest of a task, or for this one call (its hash). */
export interface Grant { kind: 'task' | 'once'; id: string; klass: ClassId; agentId: string; taskId?: string | null; hash?: string }
/**
 * Grants already issued. Part 5 ships `noGrants`; part 4 implements the lookup, the issuing and the spending.
 * `find`: only a grant that is not revoked and whose task is not closed; a `once` grant not used yet and not expired;
 * a `task` grant never for an irreversible class.
 * `consume(grant, checkId)`: spends the grant on the log row `checkId`. The caller of `decide()` calls it in the same
 * db.tx that writes that `guard_checks` row; false means the grant is gone and the outcome is `ask_owner`.
 */
export interface GrantLookup { find(ctx: DecideCtx): Grant | null; consume(grant: Grant, checkId: string): boolean }
export const noGrants: GrantLookup = { find: () => null, consume: () => false };

export interface DecideDeps { table: Pick<GuardTable, 'decide'>; grants?: GrantLookup }
export interface GuardDecision { action: GuardAction; level: Level | null; reason: string; grant?: Grant }

/** Strings of a value masked wherever they are, keys sorted: the form a call is hashed and logged in. */
export function maskDeep(v: unknown, secrets: readonly string[]): unknown {
  if (typeof v === 'string') return mask(v, secrets);
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, secrets));
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, maskDeep((v as Record<string, unknown>)[k], secrets)]));
  return v;
}
/** JSON with the keys of every object sorted: the same call gives the same text whatever order its keys came in. */
export function canonicalJson(v: unknown): string {
  const sort = (x: unknown): unknown => (Array.isArray(x) ? x.map(sort) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])])) : x);
  return JSON.stringify(sort(v ?? null)) ?? 'null';
}

/**
 * A stable hash of a call: sha256 of the masked command (shell) or of `server/tool` + canonical JSON (sorted keys) of
 * the masked params. Computed from the masked text only; the guard's one hash function (part 4's grants use it too).
 */
export function callHash(call: GuardCall, secrets: readonly string[]): string {
  const text = call.kind === 'shell' ? mask(call.command, secrets)
    : call.kind === 'outside_call' ? `${call.server}/${call.tool} ${canonicalJson(maskDeep(call.params, secrets))}`
    : `people:${call.messageId}`;
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Whether a grant covers this action. It has to be for this agent and this class. An irreversible class is covered
 * only by a one-time grant for exactly this call (the same hash): a grant for a task never covers it. A task grant
 * covers the task it was given for; a one-time grant, the call with its hash.
 */
function covers(g: Grant, ctx: DecideCtx): boolean {
  if (g.agentId !== ctx.agentId || g.klass !== ctx.klass) return false;
  if (isIrreversible(ctx.klass)) return g.kind === 'once' && !!g.hash && g.hash === ctx.hash;
  if (g.kind === 'once') return !!g.hash && g.hash === ctx.hash;
  return !!ctx.taskId && g.taskId === ctx.taskId;
}

/** The level the table gives the class; a table that cannot be read gives 1, never a laxer level. */
function levelOf(ctx: DecideCtx, table: DecideDeps['table']): Level {
  try { return table.decide(ctx.klass, ctx.role, ctx.projectId || null); } catch (e) {
    console.warn(`[aya] guard table not read: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
}

export function decide(ctx: DecideCtx, deps: DecideDeps): GuardDecision {
  const { call } = ctx;
  // 1. texts to people: always the owner, in both modes, never through the table or a grant
  if (call.kind === 'people') return { action: 'ask_owner', level: 1, reason: 'тексты людям всегда через владельца' };
  if (call.kind === 'outside_call' && isPeopleFacing(call.tool, call.readOnly)) {
    return { action: 'refuse', level: null, reason: PEOPLE_REFUSAL(call.tool) };
  }
  const level = levelOf(ctx, deps.table);
  // 2. `current`: every outside action passes the owner, as before the table; grants are not looked at
  if (ctx.mode === 'current') return { action: 'ask_owner', level, reason: 'режим current: каждое внешнее действие через владельца' };
  // 3. the class table: an irreversible class is always 1 there; a grant takes no part at 3 and 2 (it is not spent)
  if (level === 3) return { action: 'run', level, reason: `уровень 3 для ${ctx.role} / ${ctx.klass}` };
  if (level === 2) return { action: 'run_review', level, reason: `уровень 2 для ${ctx.role} / ${ctx.klass}: выполнено, строка на проверку` };
  // 4. the level asks the owner: a grant the owner already gave may stand in for the ask
  const grant = (deps.grants ?? noGrants).find(ctx);
  if (grant && covers(grant, ctx)) return { action: 'run', level, reason: `разрешено владельцем (${grant.kind === 'once' ? 'этот вызов' : 'на задачу'}, ${grant.id})`, grant };
  return { action: 'ask_owner', level, reason: isIrreversible(ctx.klass) ? `${ctx.klass}: необратимо, всегда через владельца` : `уровень 1 для ${ctx.role} / ${ctx.klass}` };
}
