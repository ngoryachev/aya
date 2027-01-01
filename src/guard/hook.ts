import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { newId, now, type Db } from '../db.js';
import { CLASSES_VERSION, strictest, type ClassId, type CompareClasses } from './axes.js';
import { classify, defaultTmpDirs, normalizeHost, PARSER_VERSION, unknownVerdict, type GuardEnv, type HostProvider, type Part, type Verdict } from './classify.js';
import { callHash, decide, type DecideCtx, type DecideDeps, type GuardAction } from './decide.js';
import { mask } from './mask.js';
import type { OwnerAsk } from '../approvals.js';
import { compareByLevels, DEFAULT_LEVELS, type Level, type Levels } from './table.js';
import { MODEL_TIMEOUT_MS, modelStep, type ModelCache, type ServiceClassifier } from './model.js';

const run = promisify(execFile);

/**
 * The guard on the shell: every command of an agent with a working copy is classified and written to the check log,
 * masked. With `guard=current` (the default) that is all: nothing is blocked, the hook always lets the call go on (the
 * shadow). With `guard=table` the class table decides: level 1 is stopped before it runs and goes to the owner as a
 * card, unless a grant of the owner covers it; levels 2 and 3 run at once, level 2 with a review mark.
 */

/** The `guard` setting: which rules the owner runs on. The log row records it. */
export type GuardMode = 'current' | 'table';
export const guardMode = (db: { setting(key: string): string | null }): GuardMode => (db.setting('guard') === 'table' ? 'table' : 'current');

/**
 * What became of a command, in `guard_checks.decision`. `shadow`: `current`, nothing decided. In `table` the parser row
 * is written `pending` and set once to what happened: `run` (level 3), `run_review` (level 2), `ask_owner` (stopped, a
 * card), `refuse`, or `passed_once` / `passed_task` (level 1 let through by a grant). Model rows are never updated.
 */
export type GuardDecisionValue = 'shadow' | 'pending' | GuardAction | 'passed_once' | 'passed_task';

/**
 * One row of `guard_checks`, as `Db.insert` takes it. A parser row has `checkId` null; the service model's row is a
 * separate row whose `checkId` is the id of the parser row it reviews, written once and never updated. `level`: what
 * the class table would decide for the class of this row (a snapshot, never recomputed; level 2 is a row for review),
 * so the model's row carries the level of the final class; `sample`: in the spot check of level-3 rows, set by
 * `GuardTable.record`; `reviewedBy`/`reviewedAt`: set from the console.
 */
export interface GuardCheckRow {
  id: string; at: string; toolUseId: string | null; command: string; class: ClassId; parts: Part[];
  source: 'parser' | 'model' | 'hand'; checkId: string | null; decision: GuardDecisionValue; mode: GuardMode;
  agentId: string; role: string; projectId: string; taskId: string | null;
  why: string | null; parserVersion: string; classesVersion: number;
  level: Level; sample: boolean; reviewedBy?: string | null; reviewedAt?: string | null;
  /** Hand rows only (source 'hand'): the connector server and tool, what came of the call, the masked error, the approval's message. */
  server?: string | null; tool?: string | null; outcome?: HandOutcome | null; error?: string | null; requestId?: string | null;
}
/** What came of a hand call, as its log row says. */
export type HandOutcome = 'ok' | 'error' | 'pending' | 'refused' | 'hand_off';

/** What a turn hands the hook: who runs the commands, where, what to mask, and where the rows go. */
export interface GuardRunCtx {
  agentId: string; role: string; projectId: string; taskId: string | null;
  protectedBranches: string[];
  /** The agent's working copy (or the directory with its copies). */
  cwd: string;
  /** Values to mask in what is written: computed once per turn. */
  secrets: string[];
  mode: GuardMode;
  hosts: HostProvider;
  /** The class table for this role and project: its levels, read at every command. Without it every class is at 1 (`local` 3). */
  table?: { levels(): Levels };
  record(row: GuardCheckRow): void;
  /** The service model for the parts the parser leaves `unknown`; without it there is no model step. */
  model?: ServiceClassifier;
  modelCache?: ModelCache | null;
  /** How two classes compare, for the parser and the model step alike; the fixed strictness order by default. */
  compare?: CompareClasses;
  /** How long the model may take for one text; 10 s by default. */
  modelTimeoutMs?: number;
  /** Replaced in tests. */
  classify?: (command: string, env: GuardEnv) => Promise<Verdict>;
  branchOf?: (dir: string) => Promise<string | null>;
  // ---- the decision in `table` (all of these given, or the hook only logs, as in `current`)
  /** The class table and the owner's grants, for `decide()`. */
  decideDeps?: DecideDeps;
  /** Where a stopped command goes: the owner's card. */
  ownerAsk?: OwnerAsk;
  /** One transaction: the decision and the taking of a grant are one step. */
  tx?: <T>(fn: () => T) => T;
  /** Sets the decision of a parser row once (`pending` → the value). */
  setDecision?: (checkId: string, value: GuardDecisionValue) => void;
  /** The final word on a check: the model's row when there is one (`finalVerdict`). */
  final?: (checkId: string) => GuardCheckRow | null;
  /** The repository (or repositories) the agent works in, for the card. */
  repo?: string | null;
  /** Hosts the command reached by ssh, scp or rsync that the project does not know, with the masked command: the owner is asked about them. */
  onUnknownHosts?: (hosts: { host: string; dirs: string[] }[], command: string) => void;
}

/** The branch checked out in a directory (`HEAD` when detached); null when git cannot tell within a short time. */
export async function branchOf(dir: string): Promise<string | null> {
  try { return (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeout: 1500 })).stdout.trim() || null; } catch { return null; }
}

const maskParts = (parts: Part[], secrets: readonly string[]): Part[] => parts.map((p) => ({ ...p, text: mask(p.text, secrets), why: mask(p.why, secrets) }));

/**
 * The table for one command: the levels of the role in the project, read once, and the comparator built from them,
 * which the parser and the model step share (the model may only tighten by the same order). A table that cannot be
 * read must not cost the row: every class at 1 then (`local` 3). Without a table `ctx.compare` may stand in (tests).
 */
function tableFor(ctx: GuardRunCtx): { levels: Levels; compare: CompareClasses } {
  let levels: Levels = DEFAULT_LEVELS;
  try { if (ctx.table) levels = ctx.table.levels(); } catch (e) { console.warn(`[aya] guard table not read: ${e instanceof Error ? e.message : String(e)}`); }
  return { levels, compare: ctx.table ? compareByLevels(levels) : ctx.compare ?? compareByLevels(levels) };
}

/** Classifies a command: its masked parser row, the verdict as it is and the table, for the model step. */
async function check(command: string, ctx: GuardRunCtx, toolUseId: string | null): Promise<{ row: GuardCheckRow; verdict: Verdict; levels: Levels; compare: CompareClasses }> {
  const { levels, compare } = tableFor(ctx);
  // a compound command takes the strictest class of its parts by the table: the lower level first
  const env: GuardEnv = { cwd: ctx.cwd, tmpDirs: defaultTmpDirs(), protectedBranches: ctx.protectedBranches, branchOf: ctx.branchOf ?? branchOf, hosts: ctx.hosts, compare };
  let v: Verdict;
  try { v = await (ctx.classify ?? classify)(command, env); }
  catch (e) { v = unknownVerdict(command, `classifier error: ${e instanceof Error ? e.message : String(e)}`); }
  const m = (t: string) => mask(t, ctx.secrets);
  const row: GuardCheckRow = {
    id: newId('gc'), at: now(), toolUseId, command: m(command), class: v.class,
    parts: maskParts(v.parts, ctx.secrets),
    source: 'parser', checkId: null, decision: 'shadow', mode: ctx.mode,
    agentId: ctx.agentId, role: ctx.role, projectId: ctx.projectId, taskId: ctx.taskId,
    why: v.why === null ? null : m(v.why), parserVersion: PARSER_VERSION, classesVersion: CLASSES_VERSION,
    // the level of the class this row records; the model's row takes it from its own class (`modelRow`)
    level: levelOf(levels, v.class), sample: false,
  };
  return { row, verdict: v, levels, compare };
}

/** Classifies a command and builds its masked log row. Never throws for a classifier error: that is an unknown row. */
export async function checkRow(command: string, ctx: GuardRunCtx, toolUseId: string | null = null): Promise<GuardCheckRow> {
  return (await check(command, ctx, toolUseId)).row;
}

/**
 * The model's row for a parser row: the same command and who ran it, the tightened verdict, masked the same way, and
 * the level the table gives the final class (what part 4 reads through `finalVerdict`).
 */
export function modelRow(parser: GuardCheckRow, v: Verdict, ctx: Pick<GuardRunCtx, 'secrets'>, levels: Levels = DEFAULT_LEVELS): GuardCheckRow {
  return {
    ...parser, id: newId('gc'), at: now(), source: 'model', checkId: parser.id, class: v.class,
    // the decision lives on the parser row only: a model row never carries its working value (`pending`)
    decision: parser.decision === 'pending' ? 'shadow' : parser.decision,
    parts: maskParts(v.parts, ctx.secrets), why: v.why === null ? null : mask(v.why, ctx.secrets),
    level: levelOf(levels, v.class), sample: false,
  };
}

/**
 * The final word on a check, by the id of its parser row: the model's row when there is one, otherwise the parser row
 * itself; null for an id the log does not know. Looks in the working log, then in the archive.
 */
export function finalVerdict(db: Db, checkId: string): GuardCheckRow | null {
  const cols = db.columns('guard_checks').join(', ');
  // the model's row wins wherever it lies: a pair cut by a move that stopped halfway still gives the model's word
  const [r] = db.rows<GuardCheckRow>('guard_checks',
    `SELECT * FROM (SELECT ${cols} FROM main.guard_checks WHERE check_id = ? OR id = ? UNION ALL SELECT ${cols} FROM archive.guard_checks WHERE check_id = ? OR id = ?)
     WHERE (check_id = ? AND source = 'model') OR (id = ? AND check_id IS NULL) ORDER BY (check_id IS NULL), at DESC, id DESC LIMIT 1`,
    checkId, checkId, checkId, checkId, checkId, checkId);
  return r ?? null;
}

/** Waits for `p`, or until the signal aborts, whichever comes first. */
async function untilAborted(p: Promise<unknown>, signal: AbortSignal | undefined): Promise<void> {
  if (!signal) { await p; return; }
  if (signal.aborted) return;
  let onAbort!: () => void;
  const aborted = new Promise<void>((r) => { onAbort = r; signal.addEventListener('abort', onAbort, { once: true }); });
  try { await Promise.race([p, aborted]); } finally { signal.removeEventListener('abort', onAbort); }
}

/** The level the table gives a class: the one point a log row's level comes from. */
export const levelOf = (levels: Levels, klass: ClassId): Level => levels[klass];

/** What the agent reads when its command is stopped. */
export const stopText = (cardId: string) => `Команда отправлена владельцу на одобрение, карточка №${cardId}. Заверши ход: тебя разбудят после решения. Не обходи остановку другими командами.`;
const deny = (reason: string) => ({ hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const, permissionDecisionReason: reason } });
const GUARD_ERROR = 'Связист не смог проверить команду, она не выполнена. Сообщи владельцу через owner_report, что связист дал ошибку, и заверши ход.';

/** The context of the decision is complete: `table` with everything the decision needs. */
const gated = (ctx: GuardRunCtx): ctx is GuardRunCtx & Required<Pick<GuardRunCtx, 'decideDeps' | 'ownerAsk' | 'setDecision' | 'final'>> =>
  ctx.mode === 'table' && !!ctx.decideDeps && !!ctx.ownerAsk && !!ctx.setDecision && !!ctx.final;

/**
 * The SDK's `PreToolUse` callback for `Bash`. Writes the row; in `current` (or without what the decision needs) lets
 * the call go on as it is; in `table` decides by the final class and stops a level-1 command that no grant covers.
 */
export function guardHook(ctx: GuardRunCtx): HookCallback {
  return async (input, toolUseID, opts) => {
    const gate = gated(ctx);
    let checkId: string | null = null;
    try {
      const i = input as PreToolUseHookInput;
      const ti = i.tool_input as { command?: unknown; description?: unknown } | null | undefined;
      const command = typeof ti?.command === 'string' ? ti.command : String(ti?.command ?? '');
      // the hosts the classifier looked up: what the card shows as the host
      const seen = new Set<string>();
      const hosts: HostProvider = { ...ctx.hosts, place: (h) => { seen.add(normalizeHost(h)); return ctx.hosts.place(h); } };
      const run = { ...ctx, hosts };
      const { row, verdict, levels, compare } = await check(command, run, i.tool_use_id ?? toolUseID ?? null);
      if (ctx.onUnknownHosts && verdict.unknownRemotes?.length) {
        try { ctx.onUnknownHosts(verdict.unknownRemotes, mask(command, ctx.secrets)); } catch (e) { console.warn(`[aya] guard unknown host not asked: ${e instanceof Error ? e.message : String(e)}`); }
      }
      if (gate) row.decision = 'pending';
      ctx.record(row);
      checkId = row.id;
      const model = ctx.model;
      if (model && verdict.parts.some((p) => p.class === 'unknown')) {
        const step = modelStep(verdict, { model, cache: ctx.modelCache, compare, timeoutMs: ctx.modelTimeoutMs ?? MODEL_TIMEOUT_MS, secrets: ctx.secrets })
          .then((v) => { if (v) ctx.record(modelRow(row, v, ctx, levels)); })
          .catch((e: unknown) => { console.warn(`[aya] guard model log failed: ${e instanceof Error ? e.message : String(e)}`); });
        // `current`: the call goes on at once and the model's row is added later; `table`: the class is waited for
        // (at most the model's timeout), unless the turn is aborted meanwhile: the decision then goes by what is
        // written so far and the model's row is added later, as in `current`
        if (ctx.mode === 'table') await untilAborted(step, opts?.signal);
      }
      if (!gate) return { continue: true };
      const description = typeof ti?.description === 'string' && ti.description.trim() ? mask(ti.description.trim(), ctx.secrets) : null;
      return await decideShell(ctx, row, command, { description, hosts: [...seen].map((h) => mask(h, ctx.secrets)), levels });
    } catch (e) {
      console.warn(`[aya] guard ${gate ? 'decision' : 'log'} failed: ${e instanceof Error ? e.message : String(e)}`);
      // in `table` a command the guard could not decide on does not run
      if (gate) { if (checkId) { try { ctx.setDecision(checkId, 'refuse'); } catch { /* stays pending */ } } return deny(GUARD_ERROR); }
    }
    return { continue: true };
  };
}

/** The decision on a written parser row in `table`: run, run with a mark, pass by a grant, or stop and open a card. */
async function decideShell(ctx: GuardRunCtx & Required<Pick<GuardRunCtx, 'decideDeps' | 'ownerAsk' | 'setDecision' | 'final'>>, row: GuardCheckRow, command: string,
  extra: { description: string | null; hosts: string[]; levels: Levels }) {
  const final = ctx.final(row.id) ?? row;
  // the model's own answer on the parts it was asked about: an irreversible one keeps the card to "once"
  const opinions = (final.source === 'model' ? final.parts : []).map((p) => p.model?.class).filter((c): c is ClassId => !!c);
  const modelClass = opinions.length ? strictest(opinions, compareByLevels(extra.levels)) : null;
  const call = { kind: 'shell' as const, command };
  const dctx: DecideCtx = {
    agentId: ctx.agentId, role: ctx.role, projectId: ctx.projectId, taskId: ctx.taskId, mode: ctx.mode, klass: final.class, call, hash: callHash(call, ctx.secrets),
    checkId: row.id, modelClass, classBy: final.source, description: extra.description, hosts: extra.hosts, repo: ctx.repo ?? null,
  };
  const tx = ctx.tx ?? (<T>(fn: () => T) => fn());
  const d = tx(() => {
    const out = decide(dctx, ctx.decideDeps);
    if (out.action === 'run' && out.grant) {
      // a grant taken by somebody else meanwhile (a `once` used twice at the same time) is no grant: the owner decides
      if (!ctx.decideDeps.grants?.consume(out.grant, row.id)) return { ...out, action: 'ask_owner' as const, grant: undefined };
      ctx.setDecision(row.id, out.grant.kind === 'once' ? 'passed_once' : 'passed_task');
      return out;
    }
    if (out.action === 'run' || out.action === 'run_review') ctx.setDecision(row.id, out.action);
    return out;
  });
  if (d.action === 'run' || d.action === 'run_review') return { continue: true };
  if (d.action === 'refuse') { ctx.setDecision(row.id, 'refuse'); return deny(d.reason); }
  const { requestId } = await ctx.ownerAsk.ask(dctx, { why: d.reason, guardRowId: row.id });
  ctx.setDecision(row.id, 'ask_owner');
  return deny(stopText(requestId));
}

/**
 * The hook of a turn in `table` whose guard context could not be built: nothing can be checked, so no Bash call runs
 * (fail closed), and the agent is told to report it.
 */
export function denyAllHook(): HookCallback {
  return async () => deny(GUARD_ERROR);
}

/** The hook as it was named while it only logged. */
export const shadowHook = guardHook;
