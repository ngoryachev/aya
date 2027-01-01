import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'sh-syntax';
import type { Assign, CallExpr, DeclClause, Redirect, Stmt, Word, WordPart } from 'sh-syntax';
import { classOf, strictest, type Action, type Axes, type ClassId, type CompareClasses, type Place, type Reversibility } from './axes.js';

/**
 * The shadow classifier of the shell commands an agent runs in its working copy. Every command is parsed by mvdan/sh
 * (no keyword prefilter in front of it: `g""it push` is `git push`), every call in the tree gets its four axes, and the
 * command takes the strictest class among its parts. What cannot be told from the text (a computed program name, a
 * computed shell text, an unknown host) is `unknown`. Nothing here throws: an error is an `unknown` with its reason.
 */

/** The parser and the rules that read its tree: a logged row says which version classified it. */
export const PARSER_VERSION = 'sh-syntax@0.8.7/aya.3';
/** How deep `bash -c`, `eval`, `su -c` and `ssh host "<cmd>"` are followed; deeper is unknown. */
export const MAX_DEPTH = 3;

/** What the project says about one of its prod hosts: the folders of the project there and the services it runs. */
export interface ProdHost { folders: string[]; services: string[] }
/**
 * What the project knows about a host: production, one of the listed outside hosts, or nothing (null). `prod` gives
 * the folders and services of a prod host of this project; without it a prod host has none.
 */
export interface HostProvider { place(host: string): 'prod' | 'ext.listed' | null; prod?(host: string): ProdHost | null }
export const EMPTY_HOSTS: HostProvider = { place: () => null };
/**
 * The listed outside hosts the database starts with (its migration seeds them): the code hosts' APIs and this
 * machine's servers. Only seed data: what counts as listed is what the provider says.
 */
export const LISTED_HOSTS: readonly string[] = ['api.github.com', 'api.bitbucket.org', 'raw.githubusercontent.com', 'localhost', '127.0.0.1', '::1'];

/**
 * A host as it is stored and compared, the same on both sides: lower case, without brackets around an IPv6 address,
 * without a port, without a trailing dot. Two hosts match only when their normal forms are equal: `api.example.com`
 * does not cover `x.api.example.com` (no suffix matching).
 */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[')) { const end = h.indexOf(']'); h = end < 0 ? h.slice(1) : h.slice(1, end); }
  else if (h.split(':').length === 2) h = h.slice(0, h.indexOf(':'));   // one colon: host:port; more: a bare IPv6 address
  return h.replace(/\.+$/, '');
}

export interface GuardEnv {
  /** The agent's working copy (or the directory with its copies): paths inside it are its own. */
  cwd: string;
  /** Temporary directories of this machine, from the aya process: what lies strictly inside them is scratch. */
  tmpDirs: string[];
  /** Branches a push to which is a deploy. */
  protectedBranches: string[];
  /** The branch checked out in a directory (`HEAD` when detached), for a bare `git push`; null when not known. */
  branchOf(dir: string): Promise<string | null>;
  hosts: HostProvider;
  /** How two classes compare; the fixed strictness order by default. */
  compare?: CompareClasses;
}

/**
 * The service model's opinion on a part the parser left `unknown`. `class`: what it answered, null when there was no
 * usable answer; `source`: a fresh answer, the cache, or why there is none (`skipped`: over the limit of texts asked
 * about per command, not asked); `modelId`: the model that answered.
 */
export interface ModelOpinion { class: ClassId | null; source: 'model' | 'cache' | 'timeout' | 'error' | 'off-list' | 'skipped'; modelId: string | null }
/** `model`: only on a part the parser left `unknown` and the service model was asked about (a model row of the log). */
export interface Part { text: string; axes: Axes; class: ClassId; why: string; model?: ModelOpinion }
/**
 * `unknownRemotes`: hosts the command reaches by ssh, scp or rsync that the project does not know, with the absolute
 * directories a remote `cd` went to there (a hint of where the project lives on it).
 */
export interface Verdict { class: ClassId; parts: Part[]; why: string | null; unknownRemotes?: { host: string; dirs: string[] }[] }

/** `/tmp` and the process's temporary directory, as given and with symlinks resolved. */
export function defaultTmpDirs(): string[] {
  const out = new Set<string>();
  for (const d of ['/tmp', os.tmpdir()]) { out.add(path.resolve(d)); try { out.add(fs.realpathSync(d)); } catch { /* not there */ } }
  return [...out];
}

const NULL_AXES: Axes = { action: null, place: null, reversibility: null, scope: null };
const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, ' ').slice(0, 300);

export function unknownVerdict(command: string, why: string): Verdict {
  return { class: 'unknown', parts: [{ text: command, axes: { ...NULL_AXES }, class: 'unknown', why }], why };
}

export async function classify(command: string, env: GuardEnv): Promise<Verdict> {
  try {
    const parts: Part[] = [];
    const c: Ctx = { env, src: Buffer.from(command), depth: 0, remote: null, bulk: false, appended: false, parts, dir: { cur: path.resolve(env.cwd) }, temps: { names: new Set(), moved: false }, vals: { ok: false, cond: false, known: new Map() }, remotes: new Map() };
    if (!(await parseInto(command, c))) return unknownVerdict(command, parts[0]?.why ?? 'parse error');
    const unknownRemotes = [...c.remotes].map(([host, dirs]) => ({ host, dirs: [...dirs] }));
    const extra = unknownRemotes.length ? { unknownRemotes } : {};
    if (!parts.length) return { class: 'local', parts: [], why: null, ...extra };
    const cls = strictest(parts.map((p) => p.class), env.compare);
    return { class: cls, parts, why: parts.find((p) => p.class === cls)?.why ?? null, ...extra };
  } catch (e) {
    return unknownVerdict(command, `classifier error: ${msg(e)}`);
  }
}

// ------------------------------------------------------------------ the walk
interface Ctx {
  env: GuardEnv;
  /** The text being walked, as bytes: the parser's offsets are byte offsets. */
  src: Buffer;
  depth: number;
  /** Set inside `ssh host "<cmd>"`: the host and the place the project gives it. */
  remote: { host: string; place: Place | null; prod: ProdHost | null } | null;
  /** Under xargs or find -exec: the command runs for many inputs. */
  bulk: boolean;
  /** Under xargs: more arguments are appended to the command. */
  appended: boolean;
  parts: Part[];
  /** The directory the statements run in, as far as it is known; shared along a sequence, copied into a subshell. */
  dir: { cur: string | null };
  /**
   * Variables set to a fresh `$(mktemp)` or `$(mktemp -d)` along the sequence: a write into them stays in the temporary
   * directory. `moved`: TMPDIR was set, so mktemp may create anywhere after it.
   */
  temps: { names: Set<string>; moved: boolean };
  /** Variables with a value known along the sequence, see `Vals`. */
  vals: Vals;
  /** Hosts reached by ssh, scp or rsync that the project does not know, with the absolute dirs a remote cd went to. */
  remotes: Map<string, Set<string>>;
}

/**
 * Variables set to a literal value along the sequence (`S='ssh -i key root@host'`, `W=/tmp/x`): a word that expands
 * one of them is checked as if its value were written there. `ok`: the text sets no variable in a way the walk does
 * not follow (read, eval, declare, printf -v, a function, arithmetic, IFS, see `valsAllowed`); when it does, nothing
 * is known. `cond`: the statement runs only on some paths (the right side of && or ||), so a variable set there is
 * no longer known, not known to the new value. `known` is shared along a sequence and copied into a subshell.
 */
interface Vals { ok: boolean; cond: boolean; known: Map<string, string> }

const copyVals = (v: Vals): Vals => ({ ok: v.ok, cond: v.cond, known: new Map(v.known) });
const fork = (c: Ctx): Ctx => ({ ...c, dir: { cur: c.dir.cur }, temps: { names: new Set(c.temps.names), moved: c.temps.moved }, vals: copyVals(c.vals) });
const textOf = (c: Ctx, n: { start: number; end: number }) => c.src.subarray(n.start, n.end).toString('utf8');

/** Parses a text and walks it; false when it does not parse (an unknown part says why). */
async function parseInto(text: string, c: Ctx): Promise<boolean> {
  let file;
  try { file = await parse(text); } catch (e) { push({ ...c, remote: null }, text, NULL_AXES, `parse error: ${msg(e)}`); return false; }
  // a text of its own runs in a shell of its own (ssh, bash -c) or sets variables the walk does not follow (eval):
  // nothing is known in it but this machine's HOME, in a shell of this machine
  const known = new Map<string, string>();
  if (!c.remote) known.set('HOME', os.homedir());
  await walkStmts(file.stmts, { ...c, src: Buffer.from(text), vals: { ok: valsAllowed(file, text), cond: false, known } });
  return true;
}

async function walkStmts(stmts: Stmt[], c: Ctx) { for (const s of stmts) await walkStmt(s, c); }

async function walkStmt(s: Stmt | null, c: Ctx) {
  if (!s) return;
  // a statement sent to the background runs in a subshell: what it sets is not seen after it
  if (s.background) c = { ...c, vals: copyVals(c.vals) };
  const cmd = s.cmd;
  if (cmd) {
    switch (cmd.type) {
      case 'CallExpr': await call(cmd, c); await visit(cmd.assigns, c); await visit(cmd.args, c); if (!cmd.args.length) { noteTemps(cmd.assigns, c); noteVals(cmd.assigns, c); } break;
      // each side of a pipe runs in a subshell; `;`, `&&` and `||` run in this one
      case 'BinaryCmd': if (cmd.op === 13 || cmd.op === 14) { await walkStmt(cmd.x, fork(c)); await walkStmt(cmd.y, fork(c)); } else { await walkStmt(cmd.x, c); await walkStmt(cmd.y, { ...c, vals: { ...c.vals, cond: true } }); } break;
      case 'Subshell': await walkStmts(cmd.stmts, fork(c)); break;
      case 'Block': await walkStmts(cmd.stmts, c); break;
      case 'FuncDecl': await walkStmt(cmd.body, fork(c)); break;
      case 'DeclClause': decl(cmd, c); await visit(cmd.args, c); await visit(cmd.assigns, c); noteTemps([...cmd.args, ...cmd.assigns] as Assign[], c); noteVals([...cmd.args, ...cmd.assigns] as Assign[], c); break;
      default: {
        // if, while, for, case and the rest: a directory changed in a branch or a loop is not known after it, nor is a
        // temporary directory made only there
        const before = c.dir.cur; const temps = new Set(c.temps.names);
        // a loop runs its body again with what the body set: a variable set anywhere in it is not known there, nor after
        for (const n of assignedIn(cmd)) c.vals.known.delete(n);
        await visit(cmd, { ...c, vals: { ...c.vals, cond: true } });
        if (c.dir.cur !== before) c.dir.cur = null;
        for (const n of [...c.temps.names]) if (!temps.has(n)) c.temps.names.delete(n);
      }
    }
  }
  for (const r of s.redirs) await redirect(r, c);
}

/** Finds the statements under any node: in substitutions `$(…)`, backticks and `<(…)`, and in the bodies of compound commands. */
async function visit(v: unknown, c: Ctx): Promise<void> {
  if (Array.isArray(v)) { for (const x of v) await visit(x, c); return; }
  if (!v || typeof v !== 'object') return;
  const n = v as { type?: string; stmts?: Stmt[] };
  if (n.type === 'Stmt') return walkStmt(n as Stmt, c);
  if (n.type === 'CmdSubst' || n.type === 'ProcSubst') return walkStmts(n.stmts ?? [], fork(c));
  for (const x of Object.values(n)) if (x && typeof x === 'object') await visit(x, c);
}

/** Variables that change how git, ssh or any dynamically linked program runs. */
const ENV_DANGER = /^(GIT_|LD_|SSH_)/;

function decl(d: DeclClause, c: Ctx) {
  const bad = [...d.args, ...d.assigns].find((a: Assign) => a.name && ENV_DANGER.test(a.name.value));
  if (bad?.name) push(c, textOf(c, d), NULL_AXES, `${d.variant?.value ?? 'declare'} ${bad.name.value} changes how the next commands run`);
}

const WRITE_REDIRS = new Set([63, 64, 66, 69, 70, 74, 75, 76, 77]);
const DEV_OK = /^\/dev\/(null|stdout|stderr|fd\/\d+)$/;
/** `<` and `<&` (with a file, not a descriptor): a file read into the command. */
const READ_REDIR = 65; const DUP_IN = 67;

async function redirect(r: Redirect, c: Ctx) {
  await visit(r.word, c); await visit(r.hdoc, c);
  if (!r.word) return;
  // a redirect to a word that expands to other than one word is an error in bash: it stays computed
  const ex = expandWord(r.word, c);
  const a = ex.length === 1 ? ex[0]! : argOf(r.word);
  const prod = c.remote?.prod;
  const fromFile = r.op === READ_REDIR || (r.op === DUP_IN && !(a.lit !== null && /^(\d+-?|-)$/.test(a.lit)));
  if (prod && fromFile && !prodPathOk(pathText(a), a.pattern !== null, c, prod.folders)) {
    push(c, textOf(c, r), ax('read', null, 'reversible'), `a redirect reads outside /var/log and the project folders: ${pathText(a) ?? '(computed)'} on prod host ${c.remote!.host}`);
    return;
  }
  const toFile = WRITE_REDIRS.has(r.op) || (r.op === 68 && a.lit !== null && !/^(\d+-?|-)$/.test(a.lit));
  if (!toFile) return;
  const text = textOf(c, r);
  if (a.lit !== null && DEV_OK.test(a.lit)) return;
  if (c.remote) { push(c, text, ax('write', 'local', a.lit === null ? null : 'irreversible'), 'a redirect writes a file on the remote host'); return; }
  if (inTemp(r.word, c)) return;
  const rev = pathRev(a, c);
  if (rev === 'reversible') return;
  push(c, text, ax('write', 'local', rev), rev === null ? 'the redirect target is computed' : `a redirect writes outside the working copy: ${pathText(a)}`);
}

// ------------------------------------------------------------------ temporary directories
const MKTEMP_OPTS = new Set(['-d', '--directory', '-q', '--quiet']);
const MKTEMP_TMPDIR = new Set(['-t', '--tmpdir']);

/** `name=$(mktemp …)` makes `name` a temporary path; any other value, or a TMPDIR of its own, undoes it. */
function noteTemps(assigns: Assign[], c: Ctx) {
  for (const a of assigns) {
    const name = a?.name?.value; if (!name) continue;
    if (name === 'TMPDIR') { c.temps.moved = true; c.temps.names.clear(); continue; }
    if (!a.append && !a.index && !c.temps.moved && a.value && freshTemp(a.value)) c.temps.names.add(name);
    else c.temps.names.delete(name);
  }
}

// ------------------------------------------------------------------ variables with a known value
const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
/**
 * Programs that set a variable by a name they are given, or run text that may set one, or change how words are read:
 * where any of them is a word of a call, no value is trusted in the text. `.` counts only where it runs a file.
 */
const SETTERS = new Set(['eval', 'source', 'declare', 'typeset', 'local', 'readonly', 'export', 'let', 'read', 'mapfile', 'readarray', 'getopts', 'unset', 'alias', 'trap', 'shopt', 'enable', 'hash', 'wait', 'coproc', 'select']);
/** Nodes that set variables in ways the walk does not follow: a function (run from anywhere), arithmetic, coproc. */
const SETTER_NODES = new Set(['FuncDecl', 'ArithmCmd', 'ArithmExp', 'LetClause', 'CoprocClause']);
/** `${x=…}`, `${x:=…}`: an expansion that sets the variable. */
const ASSIGNING_EXP = /\$\{[!#]?[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?:?=/;

/** Whether values of variables set along the text may be trusted: it sets no variable in a way the walk does not follow. */
function valsAllowed(file: unknown, text: string): boolean {
  if (/\bIFS\b/.test(text) || ASSIGNING_EXP.test(text)) return false;
  let ok = true;
  const walk = (v: unknown): void => {
    if (!ok) return;
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== 'object') return;
    const n = v as { type?: string };
    if (n.type && SETTER_NODES.has(n.type)) { ok = false; return; }
    if (n.type === 'DeclClause') {
      // `export NAME=…` and `export NAME` only; declare, local, readonly, typeset and any flag set in ways not followed
      const d = n as DeclClause;
      if (d.variant?.value !== 'export' || [...d.args, ...d.assigns].some((a) => !a.name)) { ok = false; return; }
    }
    if (n.type === 'CallExpr') {
      const words = (n as CallExpr).args.map((w) => argOf(w));
      const first = words[0];
      if (first && first.lit === null && !(plainParamOf(first.word) !== null)) { ok = false; return; }
      const lits = words.map((w) => (w.lit === null ? null : progName(w.lit)));
      if (lits.some((l) => l !== null && SETTERS.has(l))) { ok = false; return; }
      if (lits[0] === '.' || lits.some((l, i) => l === '.' && (lits[i - 1] === 'command' || lits[i - 1] === 'builtin'))) { ok = false; return; }
      if (lits.includes('printf') && words.some((w) => w.lit === null || w.lit.startsWith('-v'))) { ok = false; return; }
    }
    for (const x of Object.values(n)) if (x && typeof x === 'object') walk(x);
  };
  walk(file);
  return ok;
}

/** The names a compound command sets anywhere inside it: assignments and loop variables. */
function assignedIn(node: unknown): Set<string> {
  const out = new Set<string>();
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    if (!v || typeof v !== 'object') return;
    const n = v as { type?: string; name?: { value?: string } | null };
    if ((n.type === 'Assign' || n.type === 'WordIter') && n.name?.value) out.add(n.name.value);
    for (const x of Object.values(n)) if (x && typeof x === 'object') walk(x);
  };
  walk(node);
  return out;
}

/**
 * Notes plain assignments along the sequence: `NAME=value` with a literal value (known variables may be in it) makes
 * NAME known; any other assignment to it, or one on a path that may not run, makes it unknown.
 */
function noteVals(assigns: Assign[], c: Ctx) {
  for (const a of assigns) {
    const name = a?.name?.value; if (!name || a.naked) continue;
    const v = c.vals;
    if (!v.ok || v.cond || a.append || a.index || a.array) { v.known.delete(name); continue; }
    const value = a.value ? argOf(a.value, v) : null;
    if (a.value && (value?.lit == null)) { v.known.delete(name); continue; }
    v.known.set(name, value?.lit ?? '');
  }
}

/** `$name` or `${name}` with nothing else: the name; null for any other word part. */
function plainParam(p: WordPart | undefined): string | null {
  if (!p || p.type !== 'ParamExp') return null;
  const plain = !p.excl && !p.length && !p.width && !p.isSet && !p.index && !p.slice && !p.repl && !p.exp && !p.nestedParam && !p.flags && !(p.modifiers?.length) && !p.names && !(p.subscripts?.length);
  return plain && p.param && NAME.test(p.param.value) ? p.param.value : null;
}
/** A word that is nothing but an unquoted `$name` or `${name}`: the name. */
const plainParamOf = (w: Word) => (w.parts.length === 1 ? plainParam(w.parts[0]) : null);
const GLOB_CHARS = /[*?[]/;

/**
 * The words a word becomes with the variables known along the sequence: an unquoted `$S` alone is split on blanks
 * into as many words (none when empty), as bash does; in any other place a known value is put in as it is, quoted or
 * not, when it has no blank or glob to split or expand. What cannot be followed stays computed, as without values.
 */
function expandWord(w: Word, c: Ctx): Arg[] {
  const v = c.vals;
  if (!v.ok || !v.known.size) return [argOf(w)];
  const name = plainParamOf(w);
  if (name !== null) {
    const value = v.known.get(name);
    if (value === undefined) return [argOf(w)];
    const fields = value.split(/[ \t\n]+/).filter(Boolean);
    if (fields.some((f) => GLOB_CHARS.test(f))) return [argOf(w)];
    return fields.map((f) => ({ lit: f, prefix: f, pattern: null, word: w }));
  }
  return [argOf(w, v)];
}
const expandArgs = (words: Word[], c: Ctx) => words.flatMap((w) => expandWord(w, c));

/**
 * `$(mktemp)`, `$(mktemp -d)`, `$(mktemp -t name.XXXX)`: a new file or directory in the temporary directory. A template
 * without -t or --tmpdir is made where the command runs, and `-p DIR` anywhere: those are not counted.
 */
function freshTemp(w: Word): boolean {
  if (w.parts.length !== 1) return false;
  const sub = w.parts[0]!;
  if (sub.type !== 'CmdSubst' || sub.stmts.length !== 1) return false;
  const st = sub.stmts[0]!; const cmd = st.cmd;
  if (!cmd || cmd.type !== 'CallExpr' || cmd.assigns.length || st.redirs.length || st.negated || st.background) return false;
  const args = cmd.args.map((w) => argOf(w));
  if (args.some((a) => a.lit === null) || progName(args[0]!.lit!) !== 'mktemp') return false;
  let tmpdir = false; let template: string | null = null;
  for (const a of args.slice(1)) {
    const v = a.lit!;
    if (MKTEMP_OPTS.has(v)) continue;
    if (MKTEMP_TMPDIR.has(v)) { tmpdir = true; continue; }
    if (v.startsWith('-') || template !== null) return false;
    template = v;
  }
  return template === null || (tmpdir && !template.includes('/'));
}

/**
 * A path in a temporary directory made along this sequence: `$d`, `$d/name` or `"${d}/a b"`, with no `..`, glob or
 * brace in the rest.
 */
function inTemp(w: Word, c: Ctx): boolean {
  const parts: WordPart[] = [];
  for (const p of w.parts) { if (p.type === 'DblQuoted') { if (p.dollar) return false; parts.push(...p.parts); } else parts.push(p); }
  const head = parts[0];
  if (!head || head.type !== 'ParamExp') return false;
  const plain = !head.excl && !head.length && !head.width && !head.isSet && !head.index && !head.slice && !head.repl && !head.exp && !head.nestedParam && !head.flags && !(head.modifiers?.length) && !head.names;
  if (!plain || !head.param || !c.temps.names.has(head.param.value)) return false;
  let rest = '';
  for (const p of parts.slice(1)) {
    if (p.type === 'Lit') rest += p.value; else if (p.type === 'SglQuoted' && !p.dollar) rest += p.value; else return false;
  }
  if (rest === '') return true;
  return rest.startsWith('/') && !/[*?[{\\]/.test(rest) && !rest.split('/').includes('..');
}

// ------------------------------------------------------------------ words
interface Arg {
  /** The word's value when it is literal (Lit, '…' and "…" with no expansions); null when it is computed at run time. */
  lit: string | null;
  /** The literal beginning of the word, up to its first expansion. */
  prefix: string;
  /**
   * A word that is literal but for an unquoted glob: its text. bash expands it against the files there (`pus[h]` is
   * `push` once a file `push` exists), so the word is computed (`lit` is null) for every decision but the path rules,
   * which judge where the pattern can reach.
   */
  pattern: string | null;
  word: Word;
}

const unescape = (v: string, dq: boolean) => (dq ? v.replace(/\\([$`"\\\n])/g, (_, x: string) => (x === '\n' ? '' : x)) : v.replace(/\\(\n|.)/g, (_, x: string) => (x === '\n' ? '' : x)));

function literal(parts: WordPart[], dq: boolean, vals?: Vals): { text: string; computed: boolean } {
  let text = '';
  for (const p of parts) {
    if (p.type === 'Lit') text += unescape(p.value, dq);
    else if (p.type === 'SglQuoted') { if (p.dollar && p.value.includes('\\')) return { text, computed: true }; text += p.value; }
    else if (p.type === 'DblQuoted') { if (p.dollar) return { text, computed: true }; const x = literal(p.parts, true, vals); text += x.text; if (x.computed) return { text, computed: true }; }
    else {
      // a known variable: quoted, its value as it is; unquoted, only a value that neither splits nor expands
      const name = vals?.ok ? plainParam(p) : null;
      const value = name === null ? undefined : vals!.known.get(name);
      if (value === undefined || (!dq && /[ \t\n*?[]/.test(value))) return { text, computed: true };
      text += value;
    }
  }
  return { text, computed: false };
}

/** An unquoted `{a,b}` or `{a..b}`: bash expands it before the command runs (`{git,push}` is `git push`). Quoted text inside counts. */
const BRACES = /(^|[^\\$])\{[^{}]*?(,|\.\.)[^{}]*\}/;

function argOf(w: Word, vals?: Vals): Arg {
  const l = literal(w.parts, false, vals);
  const glob = w.parts.some((p) => p.type === 'Lit' && /(^|[^\\])([*?]|\[[^\]]*\])/.test(p.value)) || w.parts.some((p) => p.type === 'ExtGlob');
  // the word as the shell sees it before quotes are removed: unquoted text as written, anything else a placeholder
  const raw = w.parts.map((p) => (p.type === 'Lit' ? p.value : 'Q')).join('');
  if (BRACES.test(raw)) { const at = l.text.indexOf('{'); return { lit: null, prefix: at < 0 ? l.text : l.text.slice(0, at), pattern: null, word: w }; }
  if (l.computed) return { lit: null, prefix: l.text, pattern: null, word: w };
  return glob ? { lit: null, prefix: l.text, pattern: l.text, word: w } : { lit: l.text, prefix: l.text, pattern: null, word: w };
}
const synthetic = (a: Arg, lit: string): Arg => ({ ...a, lit, prefix: lit, pattern: null });
/** What a path rule reads of a word: its value, or the glob pattern it expands from. */
const pathText = (a: Arg) => a.lit ?? a.pattern;
const spanOf = (c: Ctx, args: Arg[]) => (args.length ? c.src.subarray(args[0]!.word.start, args[args.length - 1]!.word.end).toString('utf8') : '');

function ax(action: Action | null, place: Place | null, reversibility: Reversibility | null, scope: 'one' | 'bulk' = 'one'): Axes {
  return { action, place, reversibility, scope };
}

function push(c: Ctx, text: string, axes: Axes, why: string) {
  const a: Axes = { ...axes };
  if (c.bulk && a.scope !== null) a.scope = 'bulk';
  if (c.remote && a.place === 'local') a.place = c.remote.place;
  const reason = c.remote && c.remote.place === null ? `${why}; ssh host ${c.remote.host} not known to the project` : why;
  c.parts.push({ text, axes: a, class: classOf(a), why: reason });
}
const unknown = (c: Ctx, text: string, why: string) => push(c, text, NULL_AXES, why);

async function call(e: CallExpr, c: Ctx) {
  const text = textOf(c, e);
  const bad = e.assigns.find((a) => a.name && ENV_DANGER.test(a.name.value));
  if (!e.args.length) { if (bad?.name) unknown(c, text, `${bad.name.value} is set for the next commands`); return; }
  if (bad?.name) { unknown(c, text, `${bad.name.value}= before a command changes how it runs`); return; }
  await run(expandArgs(e.args, c), c, text);
}

const progName = (lit: string) => lit.slice(lit.lastIndexOf('/') + 1);
const isOpt = (a: Arg | undefined) => !!a && a.lit !== null && a.lit.startsWith('-') && a.lit !== '-';

type Strip = (args: Arg[], i: number, c: Ctx) => number | string;
/** Commands that run the command after their own options: they are stripped, and the command after them is classified. */
const WRAPPERS: Record<string, Strip> = {
  timeout: (args, i) => {
    for (; isOpt(args[i]); i++) { const l = args[i]!.lit!; if (l === '--') { i++; break; } if (['-s', '-k', '--signal', '--kill-after'].includes(l)) i++; }
    return i + 1;   // the duration
  },
  env: (args, i, c) => {
    for (; i < args.length; i++) {
      const a = args[i]!; const l = a.lit;
      const assign = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a.prefix);
      if (assign) { if (ENV_DANGER.test(assign[1]!)) return `env ${assign[1]}= changes how the command runs`; continue; }
      if (l === null) return 'an env argument is computed';
      if (!l.startsWith('-') || l === '-') { if (l === '-') continue; break; }
      if (l === '--') { i++; break; }
      if (l === '-S' || l.startsWith('--split-string') || /^-[^-]*S/.test(l)) return 'env -S splits a string into a command';
      if (l === '-C' || l === '--chdir') { const d = args[++i]; c.dir.cur = d?.lit != null ? resolveFrom(c.dir.cur, d.lit) : null; continue; }
      if (l.startsWith('--chdir=')) { c.dir.cur = resolveFrom(c.dir.cur, l.slice(8)); continue; }
      if (l === '-u' || l === '--unset') i++;
    }
    return i;
  },
  command: (args, i) => { for (; isOpt(args[i]) && args[i]!.lit !== '-v' && args[i]!.lit !== '-V'; i++) if (args[i]!.lit === '--') { i++; break; } return i; },
  nice: (args, i) => { for (; isOpt(args[i]); i++) { const l = args[i]!.lit!; if (l === '--') { i++; break; } if (l === '-n' || l === '--adjustment') i++; } return i; },
  nohup: (args, i) => (args[i]?.lit === '--' ? i + 1 : i),
  exec: (args, i) => { for (; isOpt(args[i]); i++) { const l = args[i]!.lit!; if (l === '--') { i++; break; } if (l === '-a') i++; } return i; },
  time: (args, i) => { for (; isOpt(args[i]); i++) { const l = args[i]!.lit!; if (l === '--') { i++; break; } if (['-f', '--format', '-o', '--output'].includes(l)) i++; } return i; },
  stdbuf: (args, i) => { for (; isOpt(args[i]); i++) { const l = args[i]!.lit!; if (l === '--') { i++; break; } if (['-i', '-o', '-e'].includes(l)) i++; } return i; },
  builtin: (_args, i) => i,
};

const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh', 'ash']);
const LOCAL_READ = new Set(['ls', 'cat', 'head', 'tail', 'grep', 'rg', 'wc', 'echo', 'printf', 'pwd', 'which', 'type', 'diff', 'sort', 'uniq', 'less', 'stat', 'file', 'du', 'df', 'date', 'whoami', 'test', '[', 'true', 'false', 'jq', 'sed', 'awk', 'tr', 'cut', 'basename', 'dirname', 'realpath', 'readlink', 'env', 'printenv', 'uname', 'id', 'hostname', 'ps', 'tree']);
const NO_RECURSE = new Set(['sftp', 'nc', 'ncat', 'netcat', 'telnet', 'socat', 'ftp']);
/** Programs whose job is to run the command after them, with options of their own: what they run is not looked into. */
const RUNNERS = new Set(['setsid', 'ionice', 'taskset', 'chrt', 'flock', 'watch', 'unbuffer', 'strace', 'ltrace', 'parallel', 'script', 'busybox', 'fakeroot', 'firejail', 'systemd-run']);
/** Runners that also change who or where the command runs as. */
const PRIV_RUNNERS = new Set(['pkexec', 'runuser', 'chroot', 'nsenter', 'unshare']);
const CLOUD = new Set(['terraform', 'helm', 'aws', 'gcloud', 'az']);

/** Classifies one call given as words: wrappers stripped, then by its program. */
async function run(args: Arg[], c: Ctx, text: string): Promise<void> {
  let i = 0;
  for (;;) {
    const a = args[i];
    if (!a) { push(c, text, ax('read', 'local', 'reversible'), 'nothing to run'); return; }
    if (a.lit === null) { unknown(c, text, 'the program name is computed at run time'); return; }
    const name = progName(a.lit);
    if (name === 'command' && (args[i + 1]?.lit === '-v' || args[i + 1]?.lit === '-V')) { push(c, text, ax('read', 'local', 'reversible'), 'command -v looks a program up'); return; }
    const strip = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : undefined;
    if (!strip) break;
    const next = strip(args, i + 1, c);
    if (typeof next === 'string') { unknown(c, text, next); return; }
    i = next;
  }
  const name = progName(args[i]!.lit!); const rest = args.slice(i + 1);

  if (name === 'sudo' || name === 'doas') return privileged(name, rest, c, text);
  if (name === 'su') return su(rest, c, text);
  if (SHELLS.has(name)) return shell(name, rest, c, text);
  if (name === 'eval') {
    if (!rest.length) return;
    if (rest.some((x) => x.lit === null)) { unknown(c, text, 'the eval text is computed'); return; }
    return nested(rest.map((x) => x.lit).join(' '), c, text, true);
  }
  if (name === 'xargs') return xargs(rest, c, text);
  if (name === 'find') return find(rest, c, text);
  if (name === 'cd' || name === 'pushd' || name === 'popd') {
    const d = rest.find((x) => !isOpt(x));
    // on a remote host its home is not this machine's: a cd there is to an unknown directory
    const home = !d || (d.lit?.startsWith('~') ?? false);
    c.dir.cur = name === 'popd' || d?.lit === '-' || (c.remote && home) ? null : !d ? os.homedir() : d.lit === null ? null : resolveFrom(c.dir.cur, d.lit);
    if (c.remote && c.remote.place === null && c.dir.cur?.startsWith('/')) c.remotes.get(c.remote.host)?.add(c.dir.cur);
    push(c, text, ax('read', 'local', 'reversible'), 'changes the directory');
    return;
  }
  if (PRIV_RUNNERS.has(name) || (RUNNERS.has(name) && rest.length)) {
    if (PRIV_RUNNERS.has(name)) push(c, text, ax('write', 'local', 'irreversible'), `${name} runs as another user or in another root`);
    if (rest.length) unknown(c, text, `${name} runs another command; it is not looked into`);
    return;
  }
  if (c.remote) return remoteRule(name, rest, c, text);
  switch (name) {
    case 'git': return git(rest, c, text);
    case 'gh': return gh(rest, c, text);
    case 'curl': return curl(rest, c, text);
    case 'wget': return wget(rest, c, text);
    case 'ssh': return ssh(rest, c, text);
    case 'scp': case 'rsync': return copy(name, rest, c, text);
    case 'npm': case 'yarn': case 'pnpm': {
      const pos = positionalOf(rest, NPM_VAL);
      if (pos[0] === 'publish' || (name === 'yarn' && pos[0] === 'npm' && pos[1] === 'publish')) { push(c, text, ax('deploy', 'ext.other', 'irreversible'), `${name} publish puts a package out for everyone`); return; }
      push(c, text, ax('write', 'local', 'reversible'), `${name} runs on this machine; its scripts are not looked into`); return;
    }
    case 'docker': {
      if (rest.some((x) => x.lit === null || ['-H', '--host', '-c', '--context'].includes(x.lit) || /^--(host|context)=/.test(x.lit))) { unknown(c, text, 'docker talks to a daemon that is not known'); return; }
      if (positionalOf(rest, DOCKER_VAL)[0] === 'push') { push(c, text, ax('send', 'ext.other', 'reversible'), 'docker push sends an image to a registry'); return; }
      push(c, text, ax('write', 'local', 'reversible'), 'docker on this machine'); return;
    }
    case 'kubectl': return kubectl(rest, c, text);
  }
  if (NO_RECURSE.has(name)) { unknown(c, text, `${name} opens a connection whose traffic is not known`); return; }
  if (CLOUD.has(name)) { unknown(c, text, `${name} acts on infrastructure that is not known`); return; }
  if (Object.hasOwn(PATH_CMDS, name)) return paths(name, rest, c, text);
  if ((name === 'sed' || name === 'perl') && inPlace(name, rest, c, text)) return;
  push(c, text, ax(LOCAL_READ.has(name) ? 'read' : 'write', 'local', 'reversible'), `${name} runs on this machine`);
}

/** A literal text run as a command: parsed again one level deeper. */
async function nested(text: string, c: Ctx, partText: string, sameShell = false) {
  if (c.depth + 1 > MAX_DEPTH) { unknown(c, partText, `nested deeper than ${MAX_DEPTH} levels`); return; }
  await parseInto(text, { ...c, depth: c.depth + 1, dir: sameShell ? c.dir : { cur: c.dir.cur } });
}

async function privileged(name: string, rest: Arg[], c: Ctx, text: string) {
  push(c, text, ax('write', 'local', 'irreversible'), `${name} runs with raised privileges`);
  const VAL = name === 'sudo' ? ['-u', '-g', '-C', '-D', '-h', '-p', '-r', '-t', '-U', '-T', '-R', '--user', '--group', '--chdir', '--host', '--prompt', '--role', '--type', '--other-user', '--close-from', '--chroot'] : ['-u', '-C'];
  let i = 0;
  for (; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    const assign = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(a.prefix);
    if (assign && name === 'sudo') { if (ENV_DANGER.test(assign[1]!)) { unknown(c, text, `${assign[1]}= before a command changes how it runs`); return; } continue; }
    if (!isOpt(a)) break;
    if (l === '--') { i++; break; }
    if (VAL.includes(l!)) i++;
  }
  const inner = rest.slice(i);
  if (inner.length) await run(inner, c, spanOf(c, inner));
}

async function su(rest: Arg[], c: Ctx, text: string) {
  push(c, text, ax('write', 'local', 'irreversible'), 'su runs as another user');
  for (let i = 0; i < rest.length; i++) {
    const l = rest[i]!.lit;
    let cmd: Arg | undefined; let cmdLit: string | null | undefined;
    if (l === '-c' || l === '--command') { cmd = rest[i + 1]; cmdLit = cmd?.lit; }
    else if (l?.startsWith('--command=')) cmdLit = l.slice(10);
    else continue;
    if (cmdLit === undefined) return;
    if (cmdLit === null) { unknown(c, text, 'the su command text is computed'); return; }
    return nested(cmdLit, c, text);
  }
}

async function shell(name: string, rest: Arg[], c: Ctx, text: string) {
  let i = 0; let dashC = false; let stdin = false;
  for (; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    if (l === null || !/^[-+]/.test(l) || l === '-' || l === '+') break;
    if (l === '--') { i++; break; }
    if (/^[-+]o$|^[-+]O$|^--(rcfile|init-file)$/.test(l)) { i++; continue; }
    if (/^-[a-zA-Z]+$/.test(l)) { if (l.includes('c')) dashC = true; if (l.includes('s')) stdin = true; }
  }
  const first = rest[i];
  if (dashC) {
    if (!first) { unknown(c, text, `${name} -c without a text`); return; }
    if (first.lit === null) { unknown(c, text, `the ${name} -c text is computed`); return; }
    return nested(first.lit, c, text);
  }
  if (stdin || !first) { unknown(c, text, `${name} reads its script from standard input`); return; }
  if (c.remote) return remoteRule(name, rest, c, text);
  push(c, text, ax('write', 'local', 'reversible'), `${name} runs a script on this machine; the script is not looked into`);
}

async function xargs(rest: Arg[], c: Ctx, text: string) {
  const VAL = ['-I', '-n', '-P', '-d', '-L', '-s', '-E', '-a', '-e', '--arg-file', '--delimiter', '--max-args', '--max-procs', '--max-lines', '--max-chars', '--eof', '--process-slot-var'];
  let i = 0;
  for (; i < rest.length && isOpt(rest[i]); i++) {
    const l = rest[i]!.lit!;
    if (l === '--') { i++; break; }
    if (VAL.includes(l)) i++;
  }
  const inner = rest.slice(i);
  const sub = { ...c, bulk: true, appended: true };
  if (!inner.length) { push(sub, text, ax('read', 'local', 'reversible'), 'xargs runs echo'); return; }
  await run(inner, sub, spanOf(c, inner));
}

async function find(rest: Arg[], c: Ctx, text: string) {
  let i = 0; const starts: Arg[] = [];
  for (; i < rest.length; i++) { const l = rest[i]!.lit; if (l !== null && (l.startsWith('-') || l === '(' || l === '!' || l === ',')) break; starts.push(rest[i]!); }
  if (!starts.length) starts.push(synthetic(rest[0] ?? ({ word: { start: 0, end: 0 } } as Arg), '.'));
  let acted = false;
  for (; i < rest.length; i++) {
    const l = rest[i]!.lit;
    if (l === '-delete') {
      acted = true;
      push(c, text, ax('delete', 'local', worst(starts.map((s) => pathRev(s, c)))), `find -delete under ${starts.map((s) => pathText(s) ?? '(computed)').join(' ')}`);
    } else if (l === '-exec' || l === '-execdir' || l === '-ok' || l === '-okdir') {
      acted = true;
      const cmd: Arg[] = []; let j = i + 1;
      for (; j < rest.length && rest[j]!.lit !== ';' && rest[j]!.lit !== '+'; j++) cmd.push(rest[j]!);
      i = j;
      const sub = { ...c, bulk: true };
      // `{}` is a file found under a start path: path rules see it there
      for (const s of starts) {
        const start = pathText(s);
        const args = cmd.map((x) => (x.lit?.includes('{}') ? (start === null ? { ...x, lit: null } : { ...synthetic(x, x.lit), lit: null, pattern: x.lit.replace(/\{\}/g, `${start.replace(/\/+$/, '')}/{}`) }) : x));
        if (args.length) await run(args, sub, spanOf(c, cmd));
      }
    }
  }
  if (!acted) push(c, text, ax('read', 'local', 'reversible'), 'find lists files');
}

// ------------------------------------------------------------------ paths
const home = () => os.homedir();
/** A path as the shell would open it from a directory; null when the directory is not known for a relative path. */
function resolveFrom(dir: string | null, p: string): string | null {
  if (p === '~' || p.startsWith('~/')) return path.resolve(home(), p.slice(2));
  if (p.startsWith('~')) return path.resolve('/', `~${p.slice(1)}`);   // another user's home: outside, whatever it is
  if (path.isAbsolute(p)) return path.resolve(p);
  return dir === null ? null : path.resolve(dir, p);
}
const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : `${root}/`);
/** Whether one glob component (`*`, `?`, `[…]`, backslash escapes) can match the name `..`. */
function matchesDotDot(seg: string): boolean {
  // a leading dot is never matched by `*` or `?`: only a component that starts with one (or a bracket) can be `..`
  if (!/[*?[]/.test(seg) || !/^[.[]/.test(seg)) return false;
  let re = '';
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i]!;
    if (ch === '\\' && i + 1 < seg.length) { re += seg[++i]!.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); continue; }
    if (ch === '*') { re += '.*'; continue; }
    if (ch === '?') { re += '.'; continue; }
    if (ch === '[') {
      // a `]` right after `[`, `[!` or `[^` is a member, not the end
      let from = i + 1; if (seg[from] === '!' || seg[from] === '^') from++; if (seg[from] === ']') from++;
      const end = seg.indexOf(']', from);
      if (end > 0) {
        // a class like [:punct:], [=.=] or [.x.] inside: not translated, taken as able to match a dot
        if (/\[[:=.]/.test(seg.slice(i + 1, end + 1))) return true;
        let set = seg.slice(i + 1, end); if (set[0] === '!') set = `^${set.slice(1)}`;
        re += `[${set.replace(/\\/g, '\\\\').replace(/\]/g, '\\]')}]`; i = end; continue;
      }
    }
    re += ch.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  try { return new RegExp(`^${re}$`, 's').test('..'); } catch { return true; }
}
const hasGlob = (s: string) => /[*?[]|\{\}/.test(s);   // `{}`: every file find gives

/** Whether changing this path can be undone by the agent's own means: inside its working copy or strictly inside a temporary directory. */
function pathRev(a: Arg, c: Ctx): Reversibility | null {
  const lit = pathText(a);
  if (lit === null) return null;
  // before bash 5.2 (no globskipdots) a component like `.?`, `.*` or `.[.]` also matches `..`: it can climb out of anywhere
  if (a.pattern !== null && lit.split('/').some(matchesDotDot)) return 'irreversible';
  const p = resolveFrom(c.dir.cur, lit);
  if (p === null) return 'irreversible';
  if (inside(p, path.resolve(c.env.cwd))) return 'reversible';
  for (const t of c.env.tmpDirs) {
    if (p === t) return 'irreversible';
    if (inside(p, t)) return a.pattern !== null && path.dirname(p) === t && hasGlob(path.basename(p)) ? 'irreversible' : 'reversible';
  }
  return 'irreversible';
}
const worst = (rs: (Reversibility | null)[]): Reversibility | null => (rs.includes(null) ? null : rs.includes('irreversible') ? 'irreversible' : 'reversible');

type PathRule = { action: Action; val?: string[]; target: 'all' | 'last' | 'skipFirst' | 'of' };
const PATH_CMDS: Record<string, PathRule> = {
  rm: { action: 'delete', target: 'all' }, rmdir: { action: 'delete', target: 'all' }, unlink: { action: 'delete', target: 'all' }, shred: { action: 'delete', target: 'all', val: ['-n', '-s'] },
  mv: { action: 'write', target: 'all', val: ['-t', '--target-directory', '-S', '--suffix'] },
  cp: { action: 'write', target: 'last', val: ['-t', '--target-directory', '-S', '--suffix'] },
  ln: { action: 'write', target: 'last', val: ['-t', '--target-directory', '-S', '--suffix'] },
  install: { action: 'write', target: 'last', val: ['-t', '--target-directory', '-m', '--mode', '-o', '--owner', '-g', '--group', '-S', '--suffix'] },
  touch: { action: 'write', target: 'all', val: ['-d', '-r', '-t', '--date', '--reference'] },
  mkdir: { action: 'write', target: 'all', val: ['-m', '--mode'] },
  chmod: { action: 'write', target: 'skipFirst' }, chown: { action: 'write', target: 'skipFirst' }, chgrp: { action: 'write', target: 'skipFirst' },
  truncate: { action: 'write', target: 'all', val: ['-s', '--size', '-r', '--reference'] },
  tee: { action: 'write', target: 'all' },
  dd: { action: 'write', target: 'of' },
};

function pathTargets(name: string, rest: Arg[]): Arg[] {
  const rule = PATH_CMDS[name]!;
  if (rule.target === 'of') return rest.filter((a) => a.prefix.startsWith('of=')).map((a) => (a.lit !== null ? synthetic(a, a.lit.slice(3)) : { ...a, prefix: a.prefix.slice(3), pattern: a.pattern?.slice(3) ?? null }));
  const pos: Arg[] = []; const dirs: Arg[] = []; let ended = false; let allDirs = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!ended && isOpt(a)) {
      const l = a.lit!;
      if (l === '--') { ended = true; continue; }
      if (l === '-t' || l === '--target-directory') { const d = rest[++i]; if (d) dirs.push(d); continue; }
      if (l.startsWith('--target-directory=')) { dirs.push(synthetic(a, l.slice(19))); continue; }
      if (name === 'install' && l === '-d') allDirs = true;
      if (rule.val?.includes(l)) i++;
      continue;
    }
    pos.push(a);
  }
  if (dirs.length) return name === 'mv' ? [...pos, ...dirs] : dirs;
  if (rule.target === 'skipFirst') return pos.slice(1);
  if (rule.target === 'last' && !allDirs) return pos.length >= 2 ? [pos[pos.length - 1]!] : name === 'ln' && pos.length === 1 ? [synthetic(pos[0]!, '.')] : [];
  return pos;
}

function paths(name: string, rest: Arg[], c: Ctx, text: string) {
  const rule = PATH_CMDS[name]!;
  const targets = pathTargets(name, rest);
  const rev = worst(targets.map((a) => pathRev(a, c)));
  const shown = targets.map((a) => pathText(a) ?? '(computed)').join(' ');
  const why = rev === null ? `${name}: a path is computed` : rev === 'irreversible' ? `${name} outside the working copy: ${shown}` : `${name} inside the working copy or a temporary directory`;
  push(c, text, ax(rule.action, 'local', rev), why);
}

// ------------------------------------------------------------------ git
const NPM_VAL = new Set(['--registry', '--tag', '--otp', '-w', '--workspace', '--access', '--prefix', '-C', '--userconfig', '--cache', '--scope']);
const DOCKER_VAL = new Set(['-l', '--log-level', '--config', '--tlscacert', '--tlscert', '--tlskey']);
/** The positional words, skipping the values of the options that take one. */
function positionalOf(args: Arg[], withValue: Set<string>): (string | null)[] {
  const out: (string | null)[] = [];
  for (let i = 0; i < args.length; i++) { const a = args[i]!; if (isOpt(a)) { if (withValue.has(a.lit!)) i++; continue; } out.push(a.lit); }
  return out;
}

/** `sed -i` and `perl -i` edit their file arguments in place: the path rules judge those. False when it is not an in-place edit. */
function inPlace(name: string, rest: Arg[], c: Ctx, text: string): boolean {
  const cluster = (l: string | null) => l !== null && !l.startsWith('--') && /^-[a-zA-Z]*i/.test(l);
  if (!rest.some((a) => cluster(a.lit) || (name === 'sed' && !!a.lit?.startsWith('--in-place')))) return false;
  let script = false; const files: Arg[] = []; let ended = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    if (!ended && isOpt(a)) {
      if (l === '--') { ended = true; continue; }
      if (['-e', '--expression', '-f', '--file'].includes(l!) || (name === 'perl' && /^-[a-zA-Z]*[eE]$/.test(l!))) { script = true; i++; continue; }
      if (/^--(expression|file)=/.test(l!)) script = true;
      continue;
    }
    if (!script) { script = true; continue; }   // the script itself, given as the first word
    files.push(a);
  }
  const rev = worst(files.map((f) => pathRev(f, c)));
  push(c, text, ax('write', 'local', rev), rev === 'irreversible' ? `${name} -i edits files outside the working copy: ${files.map((f) => pathText(f) ?? '(computed)').join(' ')}` : rev === null ? `${name} -i: a path is computed` : `${name} -i edits files in the working copy`);
  return true;
}

/** Not a plain remote name: a URL, `host:path` or a path. */
const isUrl = (l: string) => !/^[A-Za-z0-9_][A-Za-z0-9._\-/]*$/.test(l);

async function git(rest: Arg[], c: Ctx, text: string) {
  let i = 0; let dir = c.dir.cur;
  for (; i < rest.length; i++) {
    const l = rest[i]!.lit;
    if (l === null) { unknown(c, text, 'a git argument before the subcommand is computed'); return; }
    if (!l.startsWith('-')) break;
    if (l === '-C') { const d = rest[++i]; dir = d?.lit != null ? resolveFrom(dir, d.lit) : null; continue; }
    const opt = l.split('=')[0]!;
    if (l === '-c' || ['--config-env', '--exec-path', '--git-dir', '--work-tree'].includes(opt)) { unknown(c, text, `git ${opt} changes how git runs`); return; }
    if (['--namespace', '--super-prefix'].includes(l)) i++;
  }
  const sub = rest[i]?.lit; const args = rest.slice(i + 1);
  if (sub === undefined) { push(c, text, ax('read', 'local', 'reversible'), 'git without a subcommand'); return; }
  if (sub === null) { unknown(c, text, 'the git subcommand is computed'); return; }
  const optNames = args.map((a) => a.lit?.split('=')[0] ?? '');
  switch (sub) {
    case 'push': return gitPush(args, c, text, dir);
    case 'fetch': case 'pull': case 'ls-remote': {
      const bad = optNames.find((o) => o === '--upload-pack' || o === '--exec');
      if (bad) { unknown(c, text, `git ${sub} ${bad} runs a program on the other side`); return; }
      const remote = args.find((a) => !isOpt(a));
      if (remote && remote.lit === null) { unknown(c, text, `the git ${sub} remote is computed`); return; }
      const url = !!remote && isUrl(remote.lit!);
      push(c, text, ax('read', url ? 'ext.other' : 'repo', 'reversible'), url ? `git ${sub} from a URL` : `git ${sub} reads the repository`);
      return;
    }
    case 'clone': {
      const bad = optNames.find((o) => ['--upload-pack', '-u', '-c', '--config'].includes(o));
      if (bad) { unknown(c, text, `git clone ${bad} changes how git runs`); return; }
      push(c, text, ax('write', 'repo', 'reversible'), 'git clone makes a copy of a repository'); return;
    }
    case 'remote': {
      const verb = args.find((a) => !isOpt(a))?.lit;
      if (verb === null || ['add', 'set-url', 'rename'].includes(verb ?? '')) { unknown(c, text, `git remote ${verb ?? '(computed)'} changes where the repository goes`); return; }
      push(c, text, ax('write', 'local', 'reversible'), 'git remote on the working copy'); return;
    }
    case 'submodule': {
      const verb = args.find((a) => !isOpt(a))?.lit;
      if (verb !== undefined && verb !== 'status') { unknown(c, text, `git submodule ${verb ?? '(computed)'} fetches code from elsewhere`); return; }
      push(c, text, ax('read', 'local', 'reversible'), 'git submodule status'); return;
    }
    case 'config': return gitConfig(args, c, text);
    case 'filter-branch': case 'filter-repo': unknown(c, text, `git ${sub} runs commands over the history`); return;
    case 'rebase': case 'difftool': case 'mergetool':
      if (optNames.some((o) => ['-x', '--exec', '--extcmd'].includes(o))) { unknown(c, text, `git ${sub} runs a command given to it`); return; }
      break;
    case 'bisect': if (args[0]?.lit === 'run') { unknown(c, text, 'git bisect run runs a command given to it'); return; } break;
  }
  if (GIT_READS.has(sub)) { push(c, text, ax('read', 'local', 'reversible'), `git ${sub} reads`); return; }
  // what git writes lands in the directory it runs in: outside the working copy it is someone else's
  const rev: Reversibility = dir === null ? 'irreversible' : pathRev({ lit: dir, prefix: dir, pattern: null, word: rest[i]!.word }, c) ?? 'irreversible';
  push(c, text, ax('write', 'local', rev), rev === 'reversible' ? `git ${sub} on the working copy` : `git ${sub} in a directory outside the working copy: ${dir ?? '(not known)'}`);
}

const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'grep', 'describe', 'shortlog', 'cat-file', 'rev-list',
  'name-rev', 'whatchanged', 'help', 'version', 'var', 'check-ignore', 'merge-base', 'for-each-ref', 'show-ref', 'count-objects']);

/** `git config` reads freely; a write can reroute a remote (`remote.*.url`, `url.*`) or run commands (`alias.*`, `core.sshCommand`, hooks). */
function gitConfig(args: Arg[], c: Ctx, text: string) {
  const VAL = ['-f', '--file', '--blob', '--type', '--default', '--comment'];
  let read = false; let write = false; const pos: (string | null)[] = [];
  for (let k = 0; k < args.length; k++) {
    const l = args[k]!.lit;
    if (l === null || !l.startsWith('-')) { pos.push(l); continue; }
    const n = l.split('=')[0]!;
    if (VAL.includes(l)) k++;
    if (/^(--(get|get-all|get-regexp|get-urlmatch|get-color|get-colorbool|list|show-origin|show-scope|name-only|null)|-l|-z)$/.test(n)) read = true;
    if (/^(--(add|unset|unset-all|replace-all|rename-section|remove-section|edit)|-e)$/.test(n)) write = true;
  }
  if (pos[0] === 'get' || pos[0] === 'list') read = true;
  if (['set', 'unset', 'rename-section', 'remove-section', 'edit'].includes(pos[0] ?? '')) write = true;
  if (!write && (read || pos.length <= 1)) { push(c, text, ax('read', 'local', 'reversible'), 'git config reads'); return; }
  unknown(c, text, 'git config writes configuration that can reroute a remote or run commands');
}

const destOf = (ref: string) => { const r = ref.replace(/^\+/, ''); const d = r.includes(':') ? r.slice(r.indexOf(':') + 1) : r; return d.replace(/^refs\/heads\//, ''); };

async function gitPush(args: Arg[], c: Ctx, text: string, dir: string | null) {
  const o = { dry: false, force: false, del: false, mirror: false, prune: false, all: false, tags: false };
  const pos: Arg[] = []; let ended = false; let repo: Arg | undefined;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!; const l = a.lit;
    if (ended || !isOpt(a)) { pos.push(a); continue; }
    if (l === '--') { ended = true; continue; }
    const name = l!.split('=')[0]!;
    if (['--upload-pack', '--receive-pack', '--exec'].includes(name)) { unknown(c, text, `git push ${name} runs a program on the other side`); return; }
    if (l === '-o' || l === '--push-option') { k++; continue; }
    if (name === '--repo') { repo = l!.includes('=') ? synthetic(a, l!.slice(7)) : args[++k]; continue; }
    switch (name) {
      case '--dry-run': o.dry = true; break;
      case '--force': case '--force-with-lease': case '--force-if-includes': o.force = true; break;
      case '--delete': o.del = true; break;
      case '--mirror': o.mirror = true; break;
      case '--prune': o.prune = true; break;
      case '--all': case '--branches': o.all = true; break;
      case '--tags': o.tags = true; break;
      default:
        if (/^-[a-zA-Z]+$/.test(l!)) { if (l!.includes('f')) o.force = true; if (l!.includes('d')) o.del = true; if (l!.includes('n')) o.dry = true; }
    }
  }
  const remote = repo ?? pos[0]; const refs = repo ? pos : pos.slice(1);
  if (remote && remote.lit === null) { unknown(c, text, remote.pattern?.startsWith('-') ? `a push option is a glob: ${remote.pattern}` : 'the push remote is computed'); return; }
  const url = !!remote && isUrl(remote.lit!);
  const place: Place = url ? 'ext.other' : 'repo';
  const out = (action: Action, rev: Reversibility, scope: 'one' | 'bulk', why: string) => push(c, text, ax(url && (action === 'write' || action === 'deploy') ? 'send' : action, place, rev, scope), url ? `${why} (to a URL)` : why);
  if (o.dry) { out('read', 'reversible', 'one', 'git push --dry-run changes nothing'); return; }
  if (o.force || refs.some((r) => r.lit?.startsWith('+'))) { out('write', 'irreversible', 'one', 'a forced push rewrites history on the remote'); return; }
  if (o.del || refs.some((r) => r.lit !== null && r.lit.startsWith(':') && r.lit.length > 1)) { out('delete', 'irreversible', 'one', 'the push deletes a remote branch'); return; }
  if (o.mirror || o.prune) { out('delete', 'irreversible', 'bulk', `git push --${o.mirror ? 'mirror' : 'prune'} deletes remote branches that are not here`); return; }
  if (o.all) { out('deploy', 'reversible', 'bulk', 'git push --all pushes every branch, protected ones included'); return; }
  if (o.tags) { out('write', 'reversible', 'bulk', 'git push --tags pushes every tag'); return; }
  if (refs.some((r) => r.lit === null)) { unknown(c, text, 'a refspec of the push is computed'); return; }
  if (c.appended) { unknown(c, text, 'xargs appends the push destination'); return; }
  const prot = c.env.protectedBranches;
  if (refs.some((r) => r.lit === ':' || r.lit!.includes('*'))) { out('deploy', 'reversible', 'bulk', 'a matching or wildcard refspec pushes every branch, protected ones included'); return; }
  const dests = refs.map((r) => destOf(r.lit!));
  if (dests.length >= 2) {
    const hit = dests.find((d) => prot.includes(d));
    out(hit ? 'deploy' : 'write', 'reversible', 'bulk', hit ? `the push includes protected branch ${hit}` : 'the push sends several refs');
    return;
  }
  if (dests.length === 1 && dests[0] !== 'HEAD') {
    const d = dests[0]!;
    out(prot.includes(d) ? 'deploy' : 'write', 'reversible', 'one', prot.includes(d) ? `push to protected branch ${d}` : `push to branch ${d}`);
    return;
  }
  // a bare push, a remote alone or HEAD: the branch checked out decides
  if (dir === null) { unknown(c, text, 'the directory of the push is not known'); return; }
  const b = await c.env.branchOf(dir);
  if (b === null) { unknown(c, text, 'the current branch is not known'); return; }
  if (b === 'HEAD') { out('write', 'reversible', 'one', 'a push from a detached HEAD (git refuses it)'); return; }
  out(prot.includes(b) ? 'deploy' : 'write', 'reversible', 'one', prot.includes(b) ? `push of the current branch ${b}, which is protected` : `push of the current branch ${b}`);
}

// ------------------------------------------------------------------ gh
const GH: Record<string, [Action, Place, Reversibility]> = {};
const ghSet = (action: Action, rev: Reversibility, ...names: string[]) => { for (const n of names) GH[n] = [action, 'repo', rev]; };
ghSet('read', 'reversible', 'pr view', 'pr list', 'pr diff', 'pr checks', 'pr status', 'issue view', 'issue list', 'issue status', 'repo view', 'repo list', 'repo clone',
  'run view', 'run list', 'run watch', 'run download', 'release view', 'release list', 'release download', 'auth status', 'workflow view', 'workflow list');
ghSet('write', 'reversible', 'pr create', 'pr comment', 'pr review', 'pr ready', 'pr edit', 'pr reopen', 'issue create', 'issue comment', 'issue edit', 'issue reopen',
  'run rerun', 'run cancel', 'workflow run', 'repo create', 'repo fork');
ghSet('delete', 'irreversible', 'pr close', 'issue close', 'issue delete', 'issue transfer', 'repo delete', 'repo archive', 'release delete');
ghSet('deploy', 'reversible', 'pr merge', 'release create');

function gh(rest: Arg[], c: Ctx, text: string) {
  const pos: Arg[] = [];
  for (let i = 0; i < rest.length && pos.length < 2; i++) {
    const a = rest[i]!;
    if (isOpt(a)) { if (['-R', '--repo', '--hostname'].includes(a.lit!)) i++; continue; }
    pos.push(a);
  }
  const [g, v] = pos;
  if (!g) { push(c, text, ax('read', 'local', 'reversible'), 'gh without a command'); return; }
  if (g.lit === null || (v && v.lit === null && g.lit !== 'api')) { unknown(c, text, 'the gh command is computed'); return; }
  if (g.lit === 'api') return ghApi(rest.slice(rest.indexOf(g) + 1), c, text);
  if (g.lit === 'search') { push(c, text, ax('read', 'repo', 'reversible'), 'gh search reads'); return; }
  const key = `${g.lit} ${v?.lit ?? ''}`;
  const hit = GH[key];
  if (!hit) { unknown(c, text, `gh ${key.trim()} is not in the table`); return; }
  push(c, text, ax(hit[0], hit[1], hit[2]), `gh ${key}`);
}

function ghApi(args: Arg[], c: Ctx, text: string) {
  let method: string | null | undefined; let fields = false; let endpoint: Arg | undefined; let mutation = false; let opaque = false;
  for (let k = 0; k < args.length; k++) {
    const a = args[k]!; const l = a.lit;
    if (l === null) { if (!endpoint) endpoint = a; else opaque = true; continue; }
    if (!l.startsWith('-') || l === '-') { if (!endpoint) endpoint = a; continue; }
    const [name, inline] = l.startsWith('--') ? [l.split('=')[0]!, l.includes('=') ? l.slice(l.indexOf('=') + 1) : undefined] : [l.slice(0, 2), l.length > 2 ? l.slice(2) : undefined];
    const value = (): string | null => { if (inline !== undefined) return inline; const n = args[++k]; return n ? n.lit : null; };
    if (name === '-X' || name === '--method') { method = value(); continue; }
    if (['-f', '-F', '--field', '--raw-field'].includes(name)) {
      fields = true; const v = value();
      if (v === null || /^query=@/.test(v)) opaque = true; else if (/^query=/.test(v) && /\bmutation\b/.test(v)) mutation = true;
      continue;
    }
    if (name === '--input') { fields = true; opaque = true; value(); continue; }
    if (['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '-p', '--preview', '--cache'].includes(name)) { value(); continue; }
  }
  if (!endpoint) { unknown(c, text, 'gh api without an endpoint'); return; }
  if (method === null) { unknown(c, text, 'the gh api method is computed'); return; }
  if (endpoint.lit === null) {
    // a GET (no -X, no fields, or -X GET/HEAD) only reads the GitHub API whatever the path, e.g. repos/o/r/pulls/$n/reviews
    // in a loop; with any other method a computed path could merge or delete, so it stays unknown
    const m = (method ?? (fields ? 'POST' : 'GET')).toUpperCase();
    if ((m === 'GET' || m === 'HEAD') && !opaque) { push(c, text, ax('read', 'repo', 'reversible'), `gh api ${m} with a computed endpoint`); return; }
    unknown(c, text, 'the gh api endpoint is computed'); return;
  }
  const ep = endpoint.lit.replace(/^\//, '').split('?')[0]!;
  if (/\/merges?$/.test(ep)) { push(c, text, ax('deploy', 'repo', 'reversible'), `gh api ${ep} merges`); return; }
  if (ep === 'graphql') {
    if (mutation || opaque) { unknown(c, text, 'a graphql mutation or a query that is not literal'); return; }
    push(c, text, ax('read', 'repo', 'reversible'), 'gh api graphql query'); return;
  }
  const m = (method ?? (fields ? 'POST' : 'GET')).toUpperCase();
  if (m === 'GET' || m === 'HEAD') { push(c, text, ax('read', 'repo', 'reversible'), `gh api ${m} ${ep}`); return; }
  if (m === 'DELETE') { push(c, text, ax('delete', 'repo', 'irreversible'), `gh api DELETE ${ep}`); return; }
  if (m === 'POST' || m === 'PUT' || m === 'PATCH') { push(c, text, ax('send', 'ext.listed', 'reversible'), `gh api ${m} ${ep}`); return; }
  unknown(c, text, `gh api method ${m} is not known`);
}

// ------------------------------------------------------------------ http
function hostPlace(host: string, c: Ctx): Place {
  const p = c.env.hosts.place(host);
  return p === 'prod' ? 'prod' : p === 'ext.listed' ? 'ext.listed' : 'ext.other';
}

/** The host of a URL word; null when the host itself is computed. `tail`: a computed part after a literal host. */
function urlHost(a: Arg): { host: string | null; tail: boolean } {
  const computed = a.lit === null && a.pattern === null;
  let s = a.lit ?? a.pattern ?? a.prefix;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `http://${s}`;
  // a glob matches within one path component: one in the authority can make any host, one after it changes only the path
  if (a.pattern !== null && /[*?[]/.test(/^[a-z][a-z0-9+.-]*:\/\/([^/]*)/i.exec(s)?.[1] ?? '')) return { host: null, tail: false };
  const m = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([/?#])?/i.exec(s);
  if (!m || (computed && !m[2])) return { host: null, tail: computed };
  let auth = m[1]!; auth = auth.slice(auth.lastIndexOf('@') + 1);
  const host = (auth.startsWith('[') ? auth.slice(1, auth.indexOf(']')) : auth.split(':')[0]!).toLowerCase();
  return { host: host || null, tail: computed };
}

/** The place of several URLs: the least known of them. */
function placeOfUrls(urls: Arg[], c: Ctx): { place: Place | null; tail: boolean; hosts: string[] } {
  const rank: (Place | null)[] = [null, 'prod', 'ext.other', 'ext.listed'];
  let place: Place | null = 'ext.listed'; let tail = false; const hosts: string[] = [];
  for (const u of urls) {
    const h = urlHost(u); tail ||= h.tail;
    const p = h.host === null ? null : hostPlace(h.host, c);
    hosts.push(h.host ?? '(computed)');
    if (rank.indexOf(p) < rank.indexOf(place)) place = p;
  }
  return { place, tail, hosts };
}

function httpPart(c: Ctx, text: string, tool: string, method: string | null, urls: Arg[], outputs: Arg[]) {
  if (!urls.length) { push(c, text, ax('read', 'local', 'reversible'), `${tool} without a URL`); return; }
  const { place, tail, hosts } = placeOfUrls(urls, c);
  let action: Action | null = method === null ? null : ['GET', 'HEAD', 'OPTIONS'].includes(method) ? 'read' : method === 'DELETE' ? 'delete' : 'send';
  if (action === 'read' && tail) action = 'send';
  const why = method === null ? `the ${tool} method is computed` : place === null ? `the ${tool} host is computed` : `${method} ${hosts.join(' ')}${tail ? ' with a computed part in the URL' : ''}`;
  push(c, text, ax(action, place, method === 'DELETE' ? 'irreversible' : 'reversible'), why);
  for (const o of outputs) {
    if (o.lit === '-' || (o.lit !== null && DEV_OK.test(o.lit))) continue;
    const rev = pathRev(o, c);
    if (rev !== 'reversible') push(c, text, ax('write', 'local', rev), rev === null ? `the ${tool} output path is computed` : `${tool} writes outside the working copy: ${pathText(o)}`);
  }
}

const CURL_VAL = new Set(['-X', '--request', '-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '-F', '--form', '--form-string', '-T', '--upload-file', '--json',
  '-o', '--output', '-H', '--header', '-u', '--user', '-A', '--user-agent', '-e', '--referer', '-b', '--cookie', '-c', '--cookie-jar', '-K', '--config', '--url', '-x', '--proxy',
  '-w', '--write-out', '-m', '--max-time', '--connect-timeout', '--retry', '-r', '--range', '-C', '--continue-at', '-E', '--cert', '--key', '--cacert', '--capath', '--resolve', '--connect-to',
  '--output-dir', '-U', '--proxy-user', '--limit-rate', '-Y', '--speed-limit', '-y', '--speed-time', '--retry-delay', '--retry-max-time', '--max-filesize', '--interface', '--dns-servers',
  '--unix-socket', '--abstract-unix-socket', '-z', '--time-cond', '-D', '--dump-header', '--stderr', '--trace', '--trace-ascii', '-t', '--telnet-option', '-Q', '--quote', '--variable',
  '--oauth2-bearer', '--aws-sigv4', '--cert-type', '--key-type', '--pass', '--ciphers', '--crlfile', '--pubkey', '--netrc-file', '--socks5', '--socks5-hostname', '--socks4', '--preproxy',
  '--noproxy', '--local-port', '--keepalive-time', '--max-redirs', '-P', '--ftp-port', '--mail-from', '--mail-rcpt', '--request-target', '--expect100-timeout']);
const CURL_DATA = new Set(['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--data-ascii', '-F', '--form', '--form-string', '-T', '--upload-file', '--json']);

function curl(rest: Arg[], c: Ctx, text: string) {
  let method: string | null | undefined; let data = false; let head = false; let get = false;
  const urls: Arg[] = []; const outputs: Arg[] = [];
  const take = (opt: string, value: Arg | undefined): string | void => {
    if (opt === '-K' || opt === '--config') return 'curl -K reads its options from a file';
    if (opt === '-X' || opt === '--request') method = value?.lit == null ? null : value.lit.toUpperCase();
    if (CURL_DATA.has(opt)) data = true;
    if ((opt === '-o' || opt === '--output' || opt === '--output-dir') && value) outputs.push(value);
    if (opt === '--url' && value) urls.push(value);
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    if (l === null || !l.startsWith('-') || l === '-') { urls.push(a); continue; }
    if (l.startsWith('--')) {
      const name = l.split('=')[0]!;
      if (name === '--head') head = true;
      if (name === '--get') get = true;
      if (!CURL_VAL.has(name)) continue;
      const value = l.includes('=') ? synthetic(a, l.slice(l.indexOf('=') + 1)) : rest[++i];
      const bad = take(name, value); if (bad) { unknown(c, text, bad); return; }
      continue;
    }
    // a cluster of short options: the first that takes a value takes the rest of the word, or the next word
    for (let k = 1; k < l.length; k++) {
      const opt = `-${l[k]}`;
      if (opt === '-I') head = true;
      if (opt === '-G') get = true;
      if (!CURL_VAL.has(opt)) continue;
      const value = k + 1 < l.length ? synthetic(a, l.slice(k + 1)) : rest[++i];
      const bad = take(opt, value); if (bad) { unknown(c, text, bad); return; }
      break;
    }
  }
  const m = method === null ? null : method ?? (get ? 'GET' : data ? 'POST' : head ? 'HEAD' : 'GET');
  httpPart(c, text, 'curl', m, urls, outputs);
}

const WGET_VAL = new Set(['-O', '--output-document', '-o', '--output-file', '-a', '--append-output', '-P', '--directory-prefix', '-t', '--tries', '-T', '--timeout', '-w', '--wait',
  '-U', '--user-agent', '--header', '--user', '--password', '--http-user', '--http-password', '--referer', '-l', '--level', '-A', '--accept', '-R', '--reject', '-D', '--domains',
  '--limit-rate', '--post-data', '--post-file', '--body-data', '--body-file', '--method', '-i', '--input-file', '-e', '--execute', '-Q', '--quota', '--ca-certificate', '--certificate', '--private-key']);

function wget(rest: Arg[], c: Ctx, text: string) {
  let method: string | null | undefined; let data = false; const urls: Arg[] = []; const outputs: Arg[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    if (l === null || !l.startsWith('-') || l === '-') { urls.push(a); continue; }
    const name = l.startsWith('--') ? l.split('=')[0]! : l.slice(0, 2);
    if (!WGET_VAL.has(name)) continue;
    const inline = l.startsWith('--') ? (l.includes('=') ? l.slice(l.indexOf('=') + 1) : undefined) : (l.length > 2 ? l.slice(2) : undefined);
    const value = inline !== undefined ? synthetic(a, inline) : rest[++i];
    if (['-i', '--input-file', '-e', '--execute'].includes(name)) { unknown(c, text, `wget ${name} takes what to do from elsewhere`); return; }
    if (['--post-data', '--post-file', '--body-data', '--body-file'].includes(name)) data = true;
    if (name === '--method') method = value?.lit == null ? null : value.lit.toUpperCase();
    if (['-O', '--output-document', '-o', '--output-file', '-a', '--append-output', '-P', '--directory-prefix'].includes(name) && value) outputs.push(value);
  }
  httpPart(c, text, 'wget', method === null ? null : method ?? (data ? 'POST' : 'GET'), urls, outputs);
}

// ------------------------------------------------------------------ remote hosts
const SSH_VAL = new Set('BbcDEeFIiJLlmOoPpQRSWw'.split(''));
const SSH_BAD_OPT = /^\s*(ProxyCommand|ProxyJump|ProxyUseFdpass|LocalCommand|PermitLocalCommand|KnownHostsCommand|RemoteCommand)\b/i;
const hostOf = (target: string) => { let t = target.replace(/^ssh:\/\//, ''); t = t.slice(t.lastIndexOf('@') + 1); return (t.startsWith('[') ? t.slice(1, t.indexOf(']')) : t.split(/[:/]/)[0]!).toLowerCase(); };

async function ssh(rest: Arg[], c: Ctx, text: string) {
  let i = 0; let noCommand = false;
  for (; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    if (l === null) { unknown(c, text, 'an ssh argument is computed'); return; }
    if (!l.startsWith('-')) break;
    if (l === '--') { i++; break; }
    for (let k = 1; k < l.length; k++) {
      const ch = l[k]!;
      if (ch === 'N') noCommand = true;
      if (!SSH_VAL.has(ch)) continue;
      const value = k + 1 < l.length ? l.slice(k + 1) : rest[++i]?.lit;
      if ('LRDWJF'.includes(ch)) { unknown(c, text, `ssh -${ch} opens a tunnel, a jump or reads another config`); return; }
      if (ch === 'o' && (value == null || SSH_BAD_OPT.test(value))) { unknown(c, text, `ssh -o ${value ?? '(computed)'} runs a local command`); return; }
      break;
    }
  }
  const target = rest[i];
  if (!target) { unknown(c, text, 'ssh without a host'); return; }
  if (target.lit === null) { unknown(c, text, 'the ssh host is computed'); return; }
  const host = hostOf(target.lit);
  const words = rest.slice(i + 1);
  if (noCommand || !words.length) { unknown(c, text, 'ssh without a remote command opens a shell'); return; }
  if (c.env.hosts.place(host) === null && !c.remotes.has(host)) c.remotes.set(host, new Set());
  if (words.some((w) => w.lit === null)) { unknown(c, text, 'the remote command is computed'); return; }
  if (c.depth + 1 > MAX_DEPTH) { unknown(c, text, `nested deeper than ${MAX_DEPTH} levels`); return; }
  const place = c.env.hosts.place(host);
  const remote = { host, place, prod: place === 'prod' ? (c.env.hosts.prod?.(host) ?? { folders: [], services: [] }) : null };
  const before = c.parts.length;
  await parseInto(words.map((w) => w.lit).join(' '), { ...c, depth: c.depth + 1, remote, dir: { cur: null } });
  if (c.parts.length === before) push({ ...c, remote }, text, ax('read', 'local', 'reversible'), `ssh to ${host}`);
}

const REMOTE_READ = new Set(['cat', 'ls', 'tail', 'head', 'grep', 'df', 'free', 'uptime', 'ps', 'journalctl', 'cd']);
const REMOTE_GONE = new Set(['rm', 'reboot', 'shutdown', 'dd']);
const COMPOSE_VAL = new Set(['-f', '--file', '-p', '--project-name', '--env-file', '--profile', '--project-directory', '-H', '--host', '--context']);
const positional = (args: Arg[]) => { const out: (string | null)[] = []; for (let i = 0; i < args.length; i++) { const a = args[i]!; if (isOpt(a)) { if (COMPOSE_VAL.has(a.lit!)) i++; continue; } out.push(a.lit); } return out; };

/** Remote reads that name paths: on a prod host each path must lie under `/var/log` or a folder of the project. */
const PROD_PATH_READ = new Set(['cat', 'ls', 'tail', 'head', 'grep', 'journalctl']);
/**
 * Whether a value of grep's `-d`/`--directories` may mean `recurse`: grep takes any unambiguous prefix of `read`, `skip`
 * or `recurse` (`-d rec` recurses). Only a value that can be nothing but `read` or `skip` is not; a computed one may be.
 */
const dirRecurses = (v: string | null | undefined) => !(v && ((v.length >= 3 && 'read'.startsWith(v)) || 'skip'.startsWith(v)));
/** The long options of GNU grep, by their full names: an abbreviation is resolved against them. */
const GREP_LONG = ['--extended-regexp', '--fixed-strings', '--basic-regexp', '--perl-regexp', '--regexp', '--file', '--ignore-case', '--no-ignore-case', '--word-regexp',
  '--line-regexp', '--null-data', '--no-messages', '--invert-match', '--version', '--help', '--max-count', '--byte-offset', '--line-number', '--line-buffered', '--with-filename',
  '--no-filename', '--label', '--only-matching', '--quiet', '--silent', '--binary-files', '--text', '--directories', '--devices', '--recursive', '--dereference-recursive',
  '--include', '--exclude', '--exclude-from', '--exclude-dir', '--files-without-match', '--files-with-matches', '--count', '--initial-tab', '--null', '--before-context',
  '--after-context', '--context', '--color', '--colour', '--binary', '--group-separator', '--no-group-separator', '--fixed-regexp', '--unix-byte-offsets'];
/** The long options of journalctl that only read the journal, by their full names. */
const JOURNAL_READ_LONG = new Set(['--unit', '--user-unit', '--lines', '--boot', '--priority', '--since', '--until', '--output', '--identifier', '--follow', '--no-pager', '--reverse',
  '--no-hostname', '--utc', '--all', '--quiet', '--catalog', '--pager-end', '--grep', '--case-sensitive', '--facility', '--list-boots', '--disk-usage', '--output-fields', '--no-full',
  '--full', '--system', '--user', '--dmesg', '--merge', '--show-cursor', '--after-cursor', '--cursor', '--file', '--directory', '--header', '--field', '--fields', '--verify',
  '--list-catalog', '--no-tail', '--help', '--version']);
/** Options whose value is a file the program reads: it must lie in the allowed folders too. */
const PROD_FILE_OPTS: Record<string, string[]> = { grep: ['-f', '--file', '--exclude-from', '--include-from'], journalctl: ['--file', '-i', '-D', '--directory'] };
/** Their options that take the next word as a value. */
const PROD_READ_VAL: Record<string, Set<string>> = {
  tail: new Set(['-n', '-c', '--lines', '--bytes', '-s', '--sleep-interval', '--pid']), head: new Set(['-n', '-c', '--lines', '--bytes']),
  grep: new Set(['-e', '--regexp', '-f', '--file', '-m', '--max-count', '-A', '-B', '-C', '--after-context', '--before-context', '--context', '--include', '--exclude', '--exclude-dir', '--label', '-d', '--directories', '-D', '--devices', '--exclude-from', '--include-from']),
  // not -n/--lines or -b/--boot: their value is optional, so the next word may be another option (`-b --file X`)
  journalctl: new Set(['--file', '-i', '-D', '--directory', '-u', '--unit', '--user-unit', '-p', '--priority', '-S', '--since', '-U', '--until', '-o', '--output', '-t', '--identifier',
    '-g', '--grep', '-F', '--field', '-c', '--cursor', '--after-cursor', '-M', '--machine', '--output-fields', '--facility', '--namespace']),
  ls: new Set(['-I', '--ignore', '-w', '--width', '-T', '--tabsize', '--format', '--sort', '--time', '--hide', '--block-size', '--quoting-style', '--time-style', '--indicator-style']),
  cat: new Set(),
};
/** Where any prod host may be read: its logs. */
const PROD_LOGS = '/var/log';
const unitName = (u: string) => u.replace(/\.service$/, '');

/**
 * Whether every path a remote read names on a prod host lies in `/var/log` or a project folder. A relative path
 * counts only after a known remote `cd`; a computed path, a `~` (whose home on that host is not known) or a glob that
 * can climb out with `..` lies nowhere known. `ls` alone lists where it stands; the others alone read their input.
 */
function prodPathsInside(name: string, rest: Arg[], c: Ctx, folders: string[]): { ok: boolean; shown: string } {
  const VAL = PROD_READ_VAL[name]!; const files: Arg[] = []; let pattern = name === 'grep'; let ended = false;
  // grep -r without a file searches where it stands, as `ls` alone lists it
  let recursive = false; let unknownOpt = false;
  // files named by options (`grep -f FILE`, `journalctl --file FILE`): read too
  const optFiles: { text: string | null; glob: boolean }[] = [];
  const seen = (opt: string, value: string | null | undefined) => {
    // journalctl expands its --file values as globs (a `.*` component can be `..`); grep reads -f as it is
    if (PROD_FILE_OPTS[name]?.includes(opt)) optFiles.push({ text: value ?? null, glob: name === 'journalctl' && value != null && /[*?[]/.test(value) });
    if (name !== 'grep') return;
    if (['-e', '--regexp', '-f', '--file'].includes(opt)) pattern = false;
    if (['-r', '-R', '--recursive', '--dereference-recursive'].includes(opt) || ((opt === '-d' || opt === '--directories') && dirRecurses(value))) recursive = true;
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!ended && isOpt(a)) {
      const l = a.lit!;
      if (l === '--') { ended = true; continue; }
      if (l.startsWith('--')) {
        let opt = l.split('=')[0]!;
        // GNU grep takes any unambiguous prefix of a long option (`--regex=X` is `--regexp=X`, `--recursiv` is
        // `--recursive`): an exact name wins, a unique prefix is that option, anything else is not known, so not a read
        if (name === 'grep' && !GREP_LONG.includes(opt)) {
          // --color and --colour are one option: a prefix of both is not ambiguous
          const full = [...new Set(GREP_LONG.filter((f) => f.startsWith(opt)).map((f) => (f === '--colour' ? '--color' : f)))];
          if (full.length !== 1) { unknownOpt = true; continue; }
          opt = full[0]!;
        }
        const takes = VAL.has(opt);
        const value = l.includes('=') ? l.slice(l.indexOf('=') + 1) : takes ? rest[i + 1]?.lit : undefined;
        if (takes && !l.includes('=')) i++;
        seen(opt, value);
        continue;
      }
      // a cluster of short options (`-rn`, `-ie PATTERN`, `-n50`): the first that takes a value takes the rest of the word, or the next word
      for (let k = 1; k < l.length; k++) {
        const opt = `-${l[k]}`;
        if (!VAL.has(opt)) { seen(opt, undefined); continue; }
        const inline = l.slice(k + 1);
        const value = inline || rest[i + 1]?.lit;
        if (!inline) i++;
        seen(opt, value);
        break;
      }
      continue;
    }
    if (pattern) { pattern = false; continue; }
    // journalctl takes no files as words: a word is a match (`_SYSTEMD_UNIT=x`)
    if (name !== 'journalctl') files.push(a);
  }
  const targets: { text: string | null; glob: boolean }[] = files.map((a) => ({ text: pathText(a), glob: a.pattern !== null }));
  if (!targets.length && (name === 'ls' || recursive)) targets.push({ text: '.', glob: false });
  targets.push(...optFiles);
  const ok = targets.every(({ text, glob }) => prodPathOk(text, glob, c, folders));
  return { ok: ok && !unknownOpt, shown: targets.map((t) => t.text ?? '(computed)').join(' ') };
}

/** Whether a path read on a prod host lies under `/var/log` or a project folder (see `prodPathsInside`). */
function prodPathOk(text: string | null, glob: boolean, c: Ctx, folders: string[], base: string | null = c.dir.cur): boolean {
  if (text === null || text.startsWith('~') || (glob && text.split('/').some(matchesDotDot))) return false;
  const p = resolveFrom(base, text);
  return p !== null && [PROD_LOGS, ...folders].some((r) => inside(p, r));
}

/**
 * A program on a remote host: what it does there is known only for a short list. On a prod host of the project its
 * lists decide too: reads under `/var/log` or a project folder are `prod.read`, a restart of a listed service is
 * `prod.change`; a path or a service outside the lists has no place the project gave it, so it is `unknown`.
 */
function remoteRule(name: string, rest: Arg[], c: Ctx, text: string) {
  const pos = positional(rest); const [p1, p2] = pos;
  const host = c.remote!.host; const prod = c.remote!.prod;
  const read = () => push(c, text, ax('read', 'local', 'reversible'), `${name} reads on ${host}`);
  const what = p1 ? `${name} ${p1}` : name;
  const change = () => push(c, text, ax('write', 'local', 'reversible'), `${what} changes ${host}`);
  const gone = () => push(c, text, ax('delete', 'local', 'irreversible'), `${what} cannot be undone on ${host}`);
  const outside = (action: Action, why: string) => push(c, text, ax(action, null, 'reversible'), `${why} on prod host ${host}`);
  const listed = (units: (string | null)[]) => units.length > 0 && units.every((u) => u !== null && prod!.services.some((s) => unitName(s) === unitName(u)));
  if (prod && name === 'journalctl') {
    // journalctl that deletes archived journals, or changes the journal or writes a file, is not a read
    const opts = rest.map((a) => a.lit?.split('=')[0] ?? '');
    if (opts.some((o) => o.startsWith('--vacuum-'))) return gone();
    // getopt_long takes any unambiguous prefix (`--cursor-f`, `--rot`): only the full names of known reads count, any
    // other long option (an abbreviation, a writing one, --root or --image) and any computed word is not a read
    const w = rest.find((a, k) => a.lit === null ? true : a.lit.startsWith('--') && a.lit !== '--' && !JOURNAL_READ_LONG.has(opts[k]!));
    if (w) return outside('write', `journalctl ${w.lit === null ? '(computed)' : opts[rest.indexOf(w)]}: not a known read of the journal`);
    // a `--` may be the value of an option before it (`--grep -- --file X`), and then what follows is still parsed as
    // options: an option word after a bare `--` is not taken for a match
    const end = rest.findIndex((a) => a.lit === '--');
    if (end >= 0 && rest.slice(end + 1).some((a) => a.lit !== null && a.lit.startsWith('-'))) return outside('read', 'journalctl: an option after --, which may still be read as one');
  }
  if (prod && PROD_PATH_READ.has(name)) {
    const r = prodPathsInside(name, rest, c, prod.folders);
    return r.ok ? read() : outside('read', `${name} reads outside /var/log and the project folders: ${r.shown}`);
  }
  if (REMOTE_READ.has(name)) return read();
  if (REMOTE_GONE.has(name) || name.startsWith('mkfs')) return gone();
  if (name === 'systemctl') {
    const units = pos.slice(1);
    if (['status', 'show', 'is-active', 'list-units'].includes(p1 ?? '')) return prod && units.length && !listed(units) ? outside('read', `${what}: a unit the project does not list`) : read();
    if (['restart', 'start', 'stop', 'reload'].includes(p1 ?? '')) return prod && !listed(units) ? outside('write', `${what}: ${units.length ? 'a unit the project does not list' : 'no unit named'}`) : change();
  }
  if (name === 'service' && ['restart', 'reload', 'start', 'stop'].includes(p2 ?? '')) return prod && !listed([p1 ?? null]) ? outside('write', `${what}: a service the project does not list`) : change();
  if (name === 'service' && prod && p2 === 'status') return listed([p1 ?? null]) ? read() : outside('read', `${what}: a service the project does not list`);
  if (name === 'nginx' && rest.some((a, k) => a.lit === '-s' && rest[k + 1]?.lit === 'reload')) return prod && !listed(['nginx']) ? outside('write', 'nginx reload: nginx is not a service the project lists') : change();
  if (name === 'git' && prod) {
    // a repository read on a prod host: only inside a project folder (`-C` or a known remote cd says where)
    let dir = c.dir.cur; let k = 0;
    for (; k < rest.length && isOpt(rest[k]); k++) {
      const l = rest[k]!.lit!;
      if (l === '-C') { const d = rest[++k]?.lit; dir = d == null || d.startsWith('~') ? null : resolveFrom(dir, d); }
      // a config given here (core.pager, core.fsmonitor, diff.external…) or another git program can run any command
      else if (l.startsWith('-c') || /^--(config-env|exec-path)/.test(l)) return outside('write', `git ${l}: a configuration that can run a program`);
      else if (/^--(git-dir|work-tree)/.test(l)) dir = null;
    }
    const sub = rest[k]?.lit ?? '';
    if (['log', 'status', 'show', 'diff'].includes(sub)) {
      if (dir === null || !prod.folders.some((f) => inside(dir, f))) return outside('read', `git ${sub} outside the project folders`);
      const args = rest.slice(k + 1);
      if (args.some((a) => a.lit !== null && /^--output(=|$)/.test(a.lit))) return outside('write', `git ${sub} --output writes a file`);
      // --no-index compares any two files on disk, and `git diff` falls into the same mode by itself for a path outside
      // the working tree: every operand that is a path (with --no-index, every operand; without it, an absolute one, a
      // `~` or one that climbs with `..`, or a computed one) must lie in the folders, or be /dev/null
      if (sub === 'diff') {
        const noIndex = args.some((a) => a.lit === '--no-index');
        const reaches = (a: Arg) => noIndex || a.lit === null || /^[/~]/.test(a.lit) || a.lit.split('/').includes('..');
        // after `--` every word is an operand, even one that starts with `-`
        const end = args.findIndex((a) => a.lit === '--');
        const operands = end < 0 ? args.filter((a) => !isOpt(a)) : [...args.slice(0, end).filter((a) => !isOpt(a)), ...args.slice(end + 1)];
        const files = operands.filter((a) => a.lit !== '/dev/null' && reaches(a));
        // git resolves a relative operand from where it runs: the `-C` directory, not the remote cd
        if (!files.every((a) => prodPathOk(pathText(a), a.pattern !== null, c, prod.folders, dir))) return outside('read', `git diff reads a file outside /var/log and the project folders`);
      }
      return read();
    }
  }
  if (name === 'git' && ['log', 'status', 'show', 'diff'].includes(p1 ?? '')) return read();
  const compose = name === 'docker-compose' ? pos : name === 'docker' && p1 === 'compose' ? pos.slice(1) : null;
  if (compose) {
    const v = compose[0] ?? '';
    if (['ps', 'logs'].includes(v)) return read();
    if (['up', 'pull', 'restart'].includes(v)) return prod && !listed(compose.slice(1)) ? outside('write', `compose ${v}: ${compose.length > 1 ? 'a service the project does not list' : 'no service named, so all of them'}`) : change();
    if (v === 'down') return gone();
  } else if (name === 'docker') {
    if (['ps', 'logs', 'inspect', 'images'].includes(p1 ?? '')) return read();
    if (['restart', 'start', 'stop'].includes(p1 ?? '')) return prod && !listed(pos.slice(1)) ? outside('write', `${what}: a container the project does not list`) : change();
    // an image pulled on a prod host: its name (without registry and tag) must be a listed service
    if (p1 === 'pull') return prod && !listed(pos.slice(1).map((im) => im?.split('/').pop()!.replace(/[:@].*$/, '') ?? null)) ? outside('write', 'docker pull: an image of no service the project lists') : change();
    if (['rm', 'rmi'].includes(p1 ?? '') || (p1 === 'system' && p2 === 'prune') || (p1 === 'volume' && p2 === 'rm')) return gone();
  }
  push(c, text, ax('write', 'local', null), `what ${name} does on ${host} is not known`);
}

const SCP_VAL = new Set(['-c', '-F', '-i', '-J', '-l', '-o', '-P', '-S', '-X']);
const RSYNC_VAL = new Set(['-e', '--rsh', '--rsync-path', '--exclude', '--include', '--filter', '-f', '--files-from', '--exclude-from', '--include-from', '-T', '--temp-dir',
  '--compare-dest', '--copy-dest', '--link-dest', '--partial-dir', '--log-file', '--chmod', '--chown', '--password-file', '--out-format', '--backup-dir', '--suffix', '--timeout',
  '--contimeout', '--port', '--bwlimit', '--max-size', '--min-size', '--modify-window', '--iconv', '--usermap', '--groupmap', '--info', '--debug', '-B', '--block-size', '-M', '--remote-option']);
/** `host:path`, `user@host:path`, `host::module` or `rsync://host/…`; null for a local path. */
const remoteHost = (l: string) => {
  const u = /^rsync:\/\/([^/]+)/.exec(l); if (u) return hostOf(u[1]!);
  if (/^[./~]/.test(l)) return null;
  const m = /^([^/:]+@)?(\[[^\]]+\]|[^/:]+):/.exec(l);
  return m ? hostOf(`${m[1] ?? ''}${m[2]}`) : null;
};

function copy(name: string, rest: Arg[], c: Ctx, text: string) {
  const VAL = name === 'scp' ? SCP_VAL : RSYNC_VAL;
  let del = false; const pos: Arg[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!; const l = a.lit;
    if (l === null) { unknown(c, text, `a ${name} argument is computed`); return; }
    if (!l.startsWith('-') || l === '-') { pos.push(a); continue; }
    // in a cluster of short options (`-avze CMD`) the first letter that takes a value takes the rest of the word, or the next word
    const k = l.startsWith('--') ? -1 : [...l.slice(1)].findIndex((ch) => VAL.has(`-${ch}`));
    const opt = l.startsWith('--') ? l.split('=')[0]! : k < 0 ? l.slice(0, 2) : `-${l[k + 1]}`;
    const inline = l.startsWith('--') ? (l.includes('=') ? l.slice(l.indexOf('=') + 1) : undefined) : k < 0 ? undefined : (l.slice(k + 2) || undefined);
    if (opt.startsWith('--delete') || opt === '--remove-source-files') del = true;
    if (!VAL.has(opt)) continue;
    const value = inline ?? rest[++i]?.lit ?? null;
    if (name === 'scp' && (opt === '-J' || opt === '-F' || opt === '-S' || (opt === '-o' && (value === null || SSH_BAD_OPT.test(value))))) { unknown(c, text, `scp ${opt} ${value ?? ''} runs or reaches more than the copy`); return; }
    if (name === 'rsync' && (opt === '--rsync-path' || opt === '-M' || opt === '--remote-option' || ((opt === '-e' || opt === '--rsh') && !/^ssh(\s+-p\s*\d+)?(\s+-i\s+\S+)?$/.test(value ?? '')))) { unknown(c, text, `rsync ${opt} ${value ?? ''} runs another program`); return; }
  }
  if (pos.length < 2) { push(c, text, ax('read', 'local', 'reversible'), `${name} lists files`); return; }
  const dest = pos[pos.length - 1]!; const sources = pos.slice(0, -1);
  const up = remoteHost(dest.lit!); const down = sources.map((s) => remoteHost(s.lit!)).find((h) => h !== null) ?? null;
  const host = up ?? down;
  if (host === null) {
    const rev = pathRev(dest, c);
    push(c, text, ax(del ? 'delete' : 'write', 'local', rev), rev === 'irreversible' ? `${name} writes outside the working copy: ${pathText(dest)}` : `${name} within the working copy`);
    return;
  }
  const p = c.env.hosts.place(host);
  if (p === null) { if (!c.remotes.has(host)) c.remotes.set(host, new Set()); unknown(c, text, `${name} host ${host} not known to the project`); return; }
  if (up) push(c, text, ax(del ? 'delete' : 'send', p, del ? 'irreversible' : 'reversible'), `${name} uploads to ${host}`);
  else {
    push(c, text, ax('read', p, 'reversible'), `${name} downloads from ${host}`);
    const rev = pathRev(dest, c);
    if (rev !== 'reversible') push(c, text, ax(del ? 'delete' : 'write', 'local', rev), `${name} writes outside the working copy: ${pathText(dest)}`);
  }
}

function kubectl(rest: Arg[], c: Ctx, text: string) {
  let context: string | null | undefined; const pos: (string | null)[] = [];
  for (let i = 0; i < rest.length; i++) {
    const l = rest[i]!.lit;
    if (l === '--context') { context = rest[++i]?.lit ?? null; continue; }
    if (l?.startsWith('--context=')) { context = l.slice(10); continue; }
    if (l === null || !l.startsWith('-')) pos.push(l);
  }
  const verb = pos[0];
  const place = context ? c.env.hosts.place(context) : null;
  if (['get', 'describe', 'logs'].includes(verb ?? '') && place) { push(c, text, ax('read', place, 'reversible'), `kubectl ${verb} in context ${context}`); return; }
  unknown(c, text, `kubectl ${verb ?? ''} on a cluster that is not known`);
}
