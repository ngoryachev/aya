import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { newId, now, type Db } from '../db.js';
import { CLASSES_VERSION, type ClassId, type CompareClasses } from './axes.js';
import { classify, defaultTmpDirs, PARSER_VERSION, unknownVerdict, type GuardEnv, type HostProvider, type Part, type Verdict } from './classify.js';
import { mask } from './mask.js';
import { compareByLevels, DEFAULT_LEVELS, type Level, type Levels } from './table.js';
import { MODEL_TIMEOUT_MS, modelStep, type ModelCache, type ServiceClassifier } from './model.js';
import type { GuardAction } from './decide.js';

const run = promisify(execFile);

/**
 * The shadow of the guard: every shell command of an agent with a working copy is classified and written to the
 * check log, masked. Nothing is blocked and nothing about the command changes: the hook always lets the call go on.
 */

/** The `guard` setting: which rules the owner runs on. In this part both behave the same; the log row records it. */
export type GuardMode = 'current' | 'table';
export const guardMode = (db: { setting(key: string): string | null }): GuardMode => (db.setting('guard') === 'table' ? 'table' : 'current');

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
/**
 * The `decision` of a log row, one vocabulary for the guard's parts: `shadow` (the shell hook only watches), `pending`,
 * the decision point's actions, and `passed_once` / `passed_task` (a grant of the owner was spent on the row).
 */
export type GuardDecisionValue = 'shadow' | 'pending' | GuardAction | 'passed_once' | 'passed_task';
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

/** The SDK's `PreToolUse` callback for `Bash`: writes the row and lets the call go on as it is. */
export function shadowHook(ctx: GuardRunCtx): HookCallback {
  return async (input, toolUseID, opts) => {
    try {
      const i = input as PreToolUseHookInput;
      const cmd = (i.tool_input as { command?: unknown } | null | undefined)?.command;
      const { row, verdict, levels, compare } = await check(typeof cmd === 'string' ? cmd : String(cmd ?? ''), ctx, i.tool_use_id ?? toolUseID ?? null);
      ctx.record(row);
      const model = ctx.model;
      if (model && verdict.parts.some((p) => p.class === 'unknown')) {
        const step = modelStep(verdict, { model, cache: ctx.modelCache, compare, timeoutMs: ctx.modelTimeoutMs ?? MODEL_TIMEOUT_MS, secrets: ctx.secrets })
          .then((v) => { if (v) ctx.record(modelRow(row, v, ctx, levels)); })
          .catch((e: unknown) => { console.warn(`[aya] guard model log failed: ${e instanceof Error ? e.message : String(e)}`); });
        // `current`: the call goes on at once and the model's row is added later; `table`: the class is waited for
        // (at most the model's timeout), for the decision of part 4, unless the turn is aborted meanwhile: the row is
        // then added later, as in `current`
        if (ctx.mode === 'table') await untilAborted(step, opts?.signal);
      }
    } catch (e) {
      console.warn(`[aya] guard log failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { continue: true };
  };
}
