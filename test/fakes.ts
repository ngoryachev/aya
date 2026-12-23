import { Db } from '../src/db.js';
import { Team } from '../src/team.js';
import { Runtime, type AgentRunner, type RunResult, type RunSpec, type TurnUsage } from '../src/runtime.js';
import { callTool } from '../src/tools.js';
import { ExecutorHttpError, type CheckpointResponse, type Executor, type ExecutorCheckpoint, type ExecutorState, type ReviewStart } from '../src/executor.js';
import type { ReviewOutcome, Wakeup } from '../src/types.js';
import type { CompressCall, CompressModel, CompressReply } from '../src/memory/model.js';
import type { PassInput } from '../src/memory/schema.js';
import { ensureBasics } from '../src/seed.js';

/** An executor whose tasks stop at scripted checkpoints and finish when those are answered. */
export class FakeExecutor implements Executor {
  tasks = new Map<string, { prompt: string; title: string; baseBranch: string | null; reworks: string[]; status: string; prUrl: string | null; pending: ExecutorCheckpoint[]; answers: { ref: string; response: CheckpointResponse }[];
    /** A review of an existing pull request: its run status, its branch (the author's), what it found. */
    review?: ReviewStart; runStatus?: string; branch?: string; outcome?: ReviewOutcome | null }>();
  /** The repository a reviewed pull request lives in, and what every review finds. */
  reviewRepo = 'https://github.com/acme/widgets';
  reviewOutcome: ReviewOutcome = { verdict: 'request_changes', summary: 'Нужна проверка границ', findings: [{ severity: 'should_fix', file: 'src/widget.ts', line: 12, title: 'Нет проверки на пустой список', description: 'Пустой список падает с исключением' }] };
  /** The next start is refused the way sdlc refuses a second review of the same pull request. */
  refuseNextStart: { status: number; error: string } | null = null;
  /** Checkpoints every new task goes through, in order. */
  plan: Omit<ExecutorCheckpoint, 'ref'>[] = [{ kind: 'approve_plan', title: 'Утвердить план', summary: 'План готов', payload: { planMd: '1. сделать' }, allowed: ['approve', 'request_changes', 'abort'] }];
  private n = 0;
  /** The repository each run was started in. */
  repoPaths: string[] = [];
  async start(input: { repoPath: string; title: string; prompt?: string; baseBranch?: string | null; baseRemote?: string | null; review?: ReviewStart }) {
    if (this.refuseNextStart) { const r = this.refuseNextStart; this.refuseNextStart = null; throw new ExecutorHttpError(`sdlc POST /tasks: ${r.error}`, r.status, r.error); }
    if (input.review) {
      // the review runs, then stops at its checkpoint with the result; the pull request is the author's from the start
      const ref = `x${++this.n}`; this.repoPaths.push(input.repoPath);
      this.tasks.set(ref, { prompt: '', title: input.title, baseBranch: null, reworks: [], status: 'running', runStatus: 'running', prUrl: `${this.reviewRepo}/pull/${input.review.prNumber}`, branch: 'feature/author-branch', pending: [], answers: [], review: input.review, outcome: null });
      return { ref };
    }
    const ref = `x${++this.n}`; this.repoPaths.push(input.repoPath);
    this.tasks.set(ref, { prompt: input.prompt ?? '', title: input.title, baseBranch: input.baseBranch ?? null, reworks: [], status: this.plan.length ? 'waiting_hil' : 'pr_open', prUrl: this.plan.length ? null : `https://example.test/pr/${this.n}`, pending: this.plan.map((c, i) => ({ ...c, ref: `${ref}-h${i}` })), answers: [] });
    return { ref };
  }
  aborted: string[] = [];
  async abort(ref: string) { this.aborted.push(ref); const t = this.tasks.get(ref)!; t.status = 'aborted'; t.pending = []; }
  async state(ref: string): Promise<ExecutorState> {
    const t = this.tasks.get(ref)!;
    const ok = t.status === 'pr_open'; const terminal = ok || t.status === 'failed' || t.status === 'aborted';
    return { status: t.status, terminal, ok, prUrl: t.prUrl, url: null, branch: t.branch ?? `aya/${ref}`, checkpoints: t.pending.slice(0, 1), ...(t.review ? { runStatus: t.runStatus ?? null, review: t.outcome ?? null } : {}) };
  }
  /** A review has run its review phase: the result waits at the approve_result checkpoint, as sdlc does with nothing published. */
  reviewed(ref: string) {
    const t = this.tasks.get(ref)!; t.outcome = this.reviewOutcome; t.status = 'pr_open'; t.runStatus = 'waiting_hil';
    t.pending = [{ ref: `${ref}-r`, kind: 'approve_result', title: 'Результат ревью', summary: 'Ревью готово', payload: { review: this.reviewOutcome }, allowed: ['approve', 'request_changes', 'abort'] }];
  }
  closed: { ref: string; opts: { closePr: boolean; deleteBranch: boolean } }[] = [];
  /** Closing fails with this, when set. */
  closeFails: string | null = null;
  async close(ref: string, opts: { closePr: boolean; deleteBranch: boolean }) {
    this.closed.push({ ref, opts });
    if (this.closeFails) throw new Error(this.closeFails);
    this.tasks.get(ref)!.status = 'closed';
  }
  async rework(ref: string, text: string) { const t = this.tasks.get(ref)!; t.reworks.push(text); t.status = 'running'; t.prUrl = null; }
  /** The quota the executor reports; null: unknown. */
  quotaNow: { used: number; window: string; resetsAt: string | null } | null = null;
  async quota() { return this.quotaNow; }
  told: { ref: string; text: string }[] = [];
  async say(ref: string, text: string) { this.told.push({ ref, text }); return 'now' as const; }
  pausedRefs: string[] = []; resumedRefs: string[] = [];
  async pause(ref: string) { this.pausedRefs.push(ref); this.tasks.get(ref)!.status = 'paused'; }
  async resume(ref: string) { this.resumedRefs.push(ref); this.tasks.get(ref)!.status = 'running'; }
  /** How each landed run was asked to be merged; undefined: the executor's own way. */
  landed: (string | undefined)[] = [];
  async land(ref: string, method?: string) { const t = this.tasks.get(ref)!; if (t.status !== 'pr_open') throw new Error(`task is ${t.status}`); t.status = 'merged'; this.landed.push(method); }
  /** The executor finishes a reworked task. */
  finish(ref: string) { const t = this.tasks.get(ref)!; t.status = 'pr_open'; t.prUrl = `https://example.test/pr/${ref}`; }
  async answer(checkpointRef: string, response: CheckpointResponse) {
    for (const [ref, t] of this.tasks) {
      if (t.pending[0]?.ref !== checkpointRef) continue;
      t.answers.push({ ref: checkpointRef, response });
      if (response.decision === 'abort') { t.status = 'aborted'; t.pending = []; return; }
      if (response.decision === 'request_changes') return;   // the same checkpoint comes back
      t.pending.shift();
      if (!t.pending.length && t.review) { t.status = 'pr_open'; t.runStatus = 'succeeded'; return; }
      if (!t.pending.length) { t.status = 'pr_open'; t.prUrl = `https://example.test/pr/${ref}`; }
      return;
    }
    throw new Error(`unknown checkpoint ${checkpointRef}`);
  }
}

export type Call = (tool: string, args?: Record<string, unknown>) => Promise<any>;
export type Script = (w: Wakeup, call: Call, spec: RunSpec) => Promise<void> | void;

/** Plays agents by role: for every wakeup the role's script calls tools the way a model would. */
export class ScriptRunner implements AgentRunner {
  scripts: Record<string, Script> = {};
  log: { alias: string; tool: string; args: unknown; result: any; isError: boolean }[] = [];
  briefReply = 'Вариант A. Так проще.';
  /** The tokens every turn reports; none by default, as a result without usage. */
  usage: TurnUsage | undefined;
  async run(spec: RunSpec): Promise<RunResult> {
    const call: Call = async (name, args = {}) => {
      const tool = spec.tools.find((t) => t.name === name);
      if (!tool) throw new Error(`role ${spec.role.name} has no tool ${name}`);
      const r = await callTool(tool, spec.ctx, args);
      let result: any = r.text; try { result = JSON.parse(r.text); } catch { /* plain text */ }
      this.log.push({ alias: spec.agent.alias, tool: name, args, result, isError: r.isError });
      return result;
    };
    const script = this.scripts[spec.role.name];
    for (const w of spec.wakeups) if (script) await script(w, call, spec);
    return { sessionId: `s-${spec.agent.id}`, costUsd: 0.01, turns: 1, text: `ход: ${spec.wakeups.map((w) => w.reason).join(', ')}`, ...(this.usage ? { usage: this.usage } : {}) };
  }
  async brief() { return this.briefReply; }
  calls(tool: string) { return this.log.filter((l) => l.tool === tool); }
}

export function makeTeam() {
  const db = new Db(':memory:');
  // the whole suite can run with the other guard mode: AYA_TEST_GUARD=table
  if (process.env.AYA_TEST_GUARD) db.setSetting('guard', process.env.AYA_TEST_GUARD);
  const executor = new FakeExecutor();
  const team = new Team({ db, executors: { fake: executor }, random: () => 0.99 });
  ensureBasics(team);
  const runner = new ScriptRunner();
  const runtime = new Runtime(team, runner, { maxRunsPerHour: 1000 });
  return { db, team, executor, runner, runtime };
}

/** A synthetic pull request as the GitHub GraphQL API gives it to a watcher. */
export interface FakePr { number: number; title: string; state?: 'OPEN' | 'MERGED' | 'CLOSED'; isDraft?: boolean; head?: string; author?: string; comments?: number; threads?: number; checks?: Record<string, string>; reviews?: { id: string; state: string; author: string }[] }

/** GitHub for watchers: answers their GraphQL queries from a list of synthetic pull requests. */
export class FakeGithub {
  prs: FakePr[] = [];
  /** The next queries fail with this, when set. */
  fail: string | null = null;
  queries: { query: string; vars: Record<string, string | number>; ghUser: string | null }[] = [];
  private node(p: FakePr) {
    return {
      number: p.number, title: p.title, state: p.state ?? 'OPEN', isDraft: !!p.isDraft, headRefOid: p.head ?? 'sha1', author: { login: p.author ?? 'dev' },
      comments: { totalCount: p.comments ?? 0 }, reviewThreads: { totalCount: p.threads ?? 0 },
      reviews: { nodes: (p.reviews ?? []).map((r) => ({ id: r.id, state: r.state, author: { login: r.author } })) },
      commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: Object.entries(p.checks ?? {}).map(([name, v]) => (v === 'PENDING' ? { __typename: 'CheckRun', name, status: 'IN_PROGRESS', conclusion: null } : { __typename: 'CheckRun', name, status: 'COMPLETED', conclusion: v })) } } } }] },
    };
  }
  gh = async (query: string, vars: Record<string, string | number>, ghUser: string | null): Promise<unknown> => {
    this.queries.push({ query, vars, ghUser });
    if (this.fail) throw new Error(this.fail);
    if (query.includes('pullRequests(')) return { repository: { pullRequests: { nodes: this.prs.filter((p) => (p.state ?? 'OPEN') === 'OPEN').map((p) => this.node(p)) } } };
    const repository: Record<string, unknown> = {};
    for (const m of query.matchAll(/p(\d+): pullRequest/g)) { const p = this.prs.find((x) => x.number === Number(m[1])); repository[`p${m[1]}`] = p ? this.node(p) : null; }
    return { repository };
  };
}

/**
 * Slack for watchers: a channel whose history is synthetic messages by conversation (`C…`) or thread (`C…:ts`).
 * It records every batch of reads, as one service session would get them.
 */
export class FakeSlack {
  name = 'slack';
  messages: Record<string, { ts: string; author: string; authorId: string; text: string }[]> = {};
  batches: { key: string; channel: string; thread?: string; oldest: string }[][] = [];
  /** Reads of these conversations fail with this text. */
  failing: Record<string, string> = {};
  /** Reads of these conversations say more was written than was read. */
  gaps: Record<string, boolean> = {};
  sent: { to: string; text: string }[] = [];
  async send(msg: { to: string; text: string; threadId: string | null }) { this.sent.push(msg); return { externalId: `${Date.now() / 1000}`, threadId: msg.threadId ?? 'th' }; }
  async history(reads: { key: string; channel: string; thread?: string; oldest: string }[]) {
    this.batches.push(reads);
    return reads.map((r) => {
      if (this.failing[r.channel]) return { key: r.key, error: this.failing[r.channel] };
      const all = this.messages[r.thread ? `${r.channel}:${r.thread}` : r.channel] ?? [];
      const messages = all.filter((m) => Number(m.ts) > Number(r.oldest)).sort((a, b) => Number(a.ts) - Number(b.ts));
      return { key: r.key, messages, ...(this.gaps[r.channel] ? { gap: true } : {}), output: messages.map((m) => `From: ${m.author} (${m.authorId})\nMessage TS: ${m.ts}\n> ${m.text}`).join('\n---\n') };
    });
  }
  post(where: string, author: string, authorId: string, text: string, at: Date) { (this.messages[where] ??= []).push({ ts: `${Math.floor(at.getTime() / 1000)}.000100`, author, authorId, text }); }
}

/**
 * The memory pass's model, scripted: each call takes the next answer (an object, or a function of the input the pass
 * sent), with its cost. `budget`: the call is cut by its spend limit. With nothing left it answers nothing.
 */
export class FakeCompressModel implements CompressModel {
  answers: (FakeCompressAnswer | ((input: PassInput) => FakeCompressAnswer))[] = [];
  calls: { input: PassInput; model: string | null; maxBudgetUsd: number }[] = [];
  /** What it answers when the script is used up; none: no answer. */
  fallback: ((input: PassInput) => FakeCompressAnswer) | null = null;
  async run(c: CompressCall): Promise<CompressReply> {
    const json = c.prompt.slice(c.prompt.indexOf('{'), c.prompt.lastIndexOf('}') + 1);
    const input = JSON.parse(json) as PassInput;
    this.calls.push({ input, model: c.model, maxBudgetUsd: c.maxBudgetUsd });
    const next = this.answers.shift() ?? this.fallback ?? undefined;
    if (!next) return { output: null, costUsd: 0, error: 'нет ответа' };
    const a = typeof next === 'function' ? next(input) : next;
    if (a.budget) return { output: null, costUsd: a.cost ?? c.maxBudgetUsd, error: 'лимит', budget: true };
    return { output: a.output, costUsd: a.cost ?? 0.1 };
  }
}
export interface FakeCompressAnswer { output?: unknown; cost?: number; budget?: boolean }
/** An answer that changes nothing but accounts for the whole tail into `to` (a new topic made if it is not there). */
export function plainAnswer(input: PassInput, extra: Record<string, unknown> = {}, to = 'notes'): Record<string, unknown> {
  const have = input.topics.some((t) => t.slug === to);
  return {
    topics: [...input.topics.filter((t) => t.slug !== to).map((t) => ({ slug: t.slug })), have ? { slug: to, text: [input.topics.find((t) => t.slug === to)!.text, ...input.tail.map((e) => e.text)].join('\n') } : { slug: to, title: 'Заметки', summary: 'Разное из журнала', place: 'body', text: input.tail.map((e) => e.text).join('\n') || 'пусто' }],
    consumed: input.tail.map((e) => ({ hash: e.hash, to })), rules_new: [], changes: [], merges: [], disputes: [], answers_applied: [], rule_conflicts: [],
    ...extra,
  };
}
