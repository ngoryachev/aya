import { createHash } from 'node:crypto';
import { isIrreversible, type ClassId } from './axes.js';
import { mask } from './mask.js';
import type { GuardMode } from './hook.js';
import type { GuardTable, Level } from './table.js';

/**
 * The one point where the guard decides what happens to an agent's call: run it, run it with a review mark, ask the
 * owner, or refuse. Nothing here reads or writes the database by itself: the class table and the grants are given.
 *
 * The contract is shared with part 5 (outside calls): the signatures are fixed. Until part 5 is merged this file is
 * written to that contract word for word; at the merge the copy that came second goes.
 */

export type GuardAction = 'run' | 'run_review' | 'ask_owner' | 'refuse';
export type GuardCall =
  | { kind: 'shell'; command: string }
  | { kind: 'outside_call'; server: string; tool: string; params: unknown }
  | { kind: 'people'; messageId: string };

/** JSON with the keys of every object sorted: the same params give the same text whatever order they came in. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
/** Every string inside a value masked: what a hash of an outside call is computed on. */
function maskDeep(v: unknown, secrets: readonly string[]): unknown {
  if (typeof v === 'string') return mask(v, secrets);
  if (Array.isArray(v)) return v.map((x) => maskDeep(x, secrets));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, maskDeep(x, secrets)]));
  return v;
}

/**
 * The hash a grant is matched by: sha256 of the masked command, or of `server/tool` and the canonical JSON of the
 * masked params. Computed on the masked text only, so nothing stored can be turned back into a secret; two calls that
 * differ only inside a masked value share a hash.
 */
export function callHash(call: GuardCall, secrets: readonly string[]): string {
  const text = call.kind === 'shell' ? `shell\n${mask(call.command, secrets)}`
    : call.kind === 'outside_call' ? `outside_call\n${mask(call.server, secrets)}/${mask(call.tool, secrets)}\n${canonical(maskDeep(call.params, secrets))}`
      : `people\n${call.messageId}`;
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export interface DecideCtx {
  agentId: string; role: string; projectId: string; taskId: string | null;
  mode: GuardMode; klass: ClassId; call: GuardCall; hash: string;
  [extra: string]: unknown;
}
export interface Grant { kind: 'task' | 'once'; id: string; klass: ClassId; agentId: string; taskId?: string | null; hash?: string }
export interface GrantLookup {
  find(ctx: DecideCtx): Grant | null;
  /** Takes the grant for this check: a `once` grant only once. False: it is no longer valid (used, expired, revoked). */
  consume(grant: Grant, checkId: string): boolean;
}
/** No grants at all: every level-1 call goes to the owner. */
export const noGrants: GrantLookup = { find: () => null, consume: () => false };
export interface DecideDeps { table: Pick<GuardTable, 'decide'>; grants?: GrantLookup }

/** Whether a grant may cover a call of this class: an irreversible class only by a `once` grant of the very same call. */
export function grantCovers(grant: Grant, ctx: Pick<DecideCtx, 'klass' | 'hash' | 'agentId'>): boolean {
  if (grant.agentId !== ctx.agentId) return false;
  if (grant.kind === 'once') return grant.hash === ctx.hash;
  return !isIrreversible(ctx.klass) && grant.klass === ctx.klass;
}

/**
 * What happens to a call. The order is fixed: people → the owner; `current` → the owner, without grants; the level of
 * the class table (3 run, 2 run with a review mark, 1 the owner); grants only where the table sends it to the owner.
 */
export function decide(ctx: DecideCtx, deps: DecideDeps): { action: GuardAction; level: Level | null; reason: string; grant?: Grant } {
  if (ctx.call.kind === 'people') return { action: 'ask_owner', level: null, reason: 'сообщение людям: решает владелец' };
  if (ctx.mode === 'current') return { action: 'ask_owner', level: null, reason: 'режим current: решает владелец' };
  const level = deps.table.decide(ctx.klass, ctx.role, ctx.projectId);
  if (level === 3) return { action: 'run', level, reason: `класс ${ctx.klass}: уровень 3` };
  if (level === 2) return { action: 'run_review', level, reason: `класс ${ctx.klass}: уровень 2, строка на проверку` };
  const grant = deps.grants?.find(ctx) ?? null;
  if (grant && grantCovers(grant, ctx)) return { action: 'run', level, reason: `класс ${ctx.klass}: уровень 1, есть разрешение (${grant.kind === 'once' ? 'один раз' : 'на задачу'})`, grant };
  return { action: 'ask_owner', level, reason: `класс ${ctx.klass}: уровень 1, решает владелец` };
}
