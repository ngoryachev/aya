import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { HookCallback, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { newId, now } from '../db.js';
import { CLASSES_VERSION, type ClassId } from './axes.js';
import { classify, defaultTmpDirs, PARSER_VERSION, unknownVerdict, type GuardEnv, type HostProvider, type Part, type Verdict } from './classify.js';
import { mask } from './mask.js';
import { compareByLevels, DEFAULT_LEVELS, type Level, type Levels } from './table.js';

const run = promisify(execFile);

/**
 * The shadow of the guard: every shell command of an agent with a working copy is classified and written to the
 * check log, masked. Nothing is blocked and nothing about the command changes: the hook always lets the call go on.
 */

/** The `guard` setting: which rules the owner runs on. In this part both behave the same; the log row records it. */
export type GuardMode = 'current' | 'table';
export const guardMode = (db: { setting(key: string): string | null }): GuardMode => (db.setting('guard') === 'table' ? 'table' : 'current');

/**
 * One row of `guard_checks`, as `Db.insert` takes it. `level`: what the class table would decide for the row's class
 * (a snapshot, never recomputed; level 2 is a row for review); `sample`: in the spot check of level-3 rows, set by
 * `GuardTable.record`; `reviewedBy`/`reviewedAt`: set from the console.
 */
export interface GuardCheckRow {
  id: string; at: string; toolUseId: string | null; command: string; class: ClassId; parts: Part[];
  source: 'parser' | 'model'; decision: 'shadow'; mode: GuardMode;
  agentId: string; role: string; projectId: string; taskId: string | null;
  why: string | null; parserVersion: string; classesVersion: number;
  level: Level; sample: boolean; reviewedBy?: string | null; reviewedAt?: string | null;
}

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
  /** Replaced in tests. */
  classify?: (command: string, env: GuardEnv) => Promise<Verdict>;
  branchOf?: (dir: string) => Promise<string | null>;
}

/** The branch checked out in a directory (`HEAD` when detached); null when git cannot tell within a short time. */
export async function branchOf(dir: string): Promise<string | null> {
  try { return (await run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir, timeout: 1500 })).stdout.trim() || null; } catch { return null; }
}

/** Classifies a command and builds its masked log row. Never throws for a classifier error: that is an unknown row. */
export async function checkRow(command: string, ctx: GuardRunCtx, toolUseId: string | null = null): Promise<GuardCheckRow> {
  // a table that cannot be read must not cost the row: every class at 1 then (`local` 3)
  let levels: Levels = DEFAULT_LEVELS;
  try { if (ctx.table) levels = ctx.table.levels(); } catch (e) { console.warn(`[aya] guard table not read: ${e instanceof Error ? e.message : String(e)}`); }
  // a compound command takes the strictest class of its parts by the table: the lower level first
  const env: GuardEnv = { cwd: ctx.cwd, tmpDirs: defaultTmpDirs(), protectedBranches: ctx.protectedBranches, branchOf: ctx.branchOf ?? branchOf, hosts: ctx.hosts, compare: compareByLevels(levels) };
  let v: Verdict;
  try { v = await (ctx.classify ?? classify)(command, env); }
  catch (e) { v = unknownVerdict(command, `classifier error: ${e instanceof Error ? e.message : String(e)}`); }
  const m = (t: string) => mask(t, ctx.secrets);
  return {
    id: newId('gc'), at: now(), toolUseId, command: m(command), class: v.class,
    parts: v.parts.map((p) => ({ ...p, text: m(p.text), why: m(p.why) })),
    source: 'parser', decision: 'shadow', mode: ctx.mode,
    agentId: ctx.agentId, role: ctx.role, projectId: ctx.projectId, taskId: ctx.taskId,
    why: v.why === null ? null : m(v.why), parserVersion: PARSER_VERSION, classesVersion: CLASSES_VERSION,
    // the level of the class this row records. A row of the model step (part 2) takes it the same way from its own
    // final class: `levelOf(levels, finalClass)`, never from the parser row's level
    level: levelOf(levels, v.class), sample: false,
  };
}

/** The level the table gives a class: the one point a log row's level comes from. */
export const levelOf = (levels: Levels, klass: ClassId): Level => levels[klass];

/** The SDK's `PreToolUse` callback for `Bash`: writes the row and lets the call go on as it is. */
export function shadowHook(ctx: GuardRunCtx): HookCallback {
  return async (input, toolUseID) => {
    try {
      const i = input as PreToolUseHookInput;
      const cmd = (i.tool_input as { command?: unknown } | null | undefined)?.command;
      ctx.record(await checkRow(typeof cmd === 'string' ? cmd : String(cmd ?? ''), ctx, i.tool_use_id ?? toolUseID ?? null));
    } catch (e) {
      console.warn(`[aya] guard log failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return { continue: true };
  };
}
