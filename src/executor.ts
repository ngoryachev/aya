import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import YAML from 'yaml';
import { newId, now } from './db.js';
import type { Checkpoint, Decider, Decision, DecisionClass, ReviewOutcome, Task } from './types.js';
import { SYSTEM, TeamError, type Actor, type Team } from './team.js';

export interface ExecutorCheckpoint { ref: string; kind: string; title: string; summary: string; payload: unknown; allowed: string[] }
export interface ExecutorState {
  status: string; terminal: boolean; ok: boolean; prUrl: string | null; url: string | null; branch: string | null; checkpoints: ExecutorCheckpoint[];
  /** The status of the executor's latest run, when it tells it: a task may already have its pull request while the run still goes on. */
  runStatus?: string | null;
  /** What the latest review phase found, when there was one. */
  review?: ReviewOutcome | null;
}
/** A review of an existing pull request instead of work of the team's own: nothing is written, and with `publish` false nothing goes to GitHub. */
export interface ReviewStart { prNumber: number; reviewMode: 'conceptual' | 'line'; publish: boolean }
/** The executor refused a request: `status` is the HTTP status, `detail` the executor's own words. */
export class ExecutorHttpError extends Error {
  constructor(message: string, public status: number, public detail: string | null) { super(message); this.name = 'ExecutorHttpError'; }
}
export interface CheckpointResponse { decision: string; comment?: string; answers?: Record<string, string>; edited?: { prompt?: string; planMd?: string; title?: string } }

/** Whatever actually does the coding work. sdlc today; the team layer only knows this interface. */
export interface Executor {
  /**
   * `baseBranch`: start the work from this branch instead of the repository's main one. `baseRemote` tells where it
   * lives: null for another task's local branch (stacked work), a remote name for the project's own long-running branch.
   */
  start(input: { repoPath: string; title: string; prompt?: string; pipeline?: string | null; baseBranch?: string | null; baseRemote?: string | null; review?: ReviewStart }): Promise<{ ref: string }>;
  state(ref: string): Promise<ExecutorState>;
  /** Close the executor's task for good. `closePr` / `deleteBranch`: whether the pull request and the branch go with it. */
  close?(ref: string, opts: { closePr: boolean; deleteBranch: boolean }): Promise<void>;
  answer(checkpointRef: string, response: CheckpointResponse): Promise<void>;
  /** Send finished work back to be changed, keeping what is already done. */
  rework(ref: string, text: string): Promise<void>;
  /** Merge the finished work into the branch it was based on. Work stacked on it is moved onto that branch. */
  land(ref: string, method?: 'merge' | 'squash' | 'rebase'): Promise<void>;
  /** Stop a run for good: its work is dropped and is not continued. */
  abort?(ref: string): Promise<void>;
  /** The page of this work in the executor's own interface, for a person to open. */
  pageUrl?(ref: string): string | null;
  /** How many pieces of work the executor is running right now, whoever started them. */
  running?(): Promise<number>;
  /** How much of the model quota is used, in percent of the tightest window, and when that window resets. Null: not known. */
  quota?(): Promise<{ used: number; window: string; resetsAt: string | null } | null>;
  /** Add a message to a run at work. `now`: the session at work reads it; `later`: it waits for the next phase. */
  say?(ref: string, text: string): Promise<'now' | 'later'>;
  /** Stop a run where it is, to be continued later. */
  pause?(ref: string): Promise<void>;
  /** Continue a paused run. */
  resume?(ref: string): Promise<void>;
}

interface SdlcTask { id: string; status: string; prUrl: string | null; branch: string | null }
interface SdlcRun { status: string }
interface SdlcPhaseRun { phaseName: string; structuredOutput: unknown | null }
interface SdlcHil { id: string; kind: string; title: string; summary: string; payload: unknown; allowedDecisions: string[]; status: string }

export class SdlcExecutor implements Executor {
  /** `model`: forces a model for every phase of the tasks started here (sdlc's own default applies when empty). */
  constructor(private base: string, private token: string, private model: string | null = process.env.AYA_SDLC_MODEL || null, private publicUrl: string | null = null) {}
  pageUrl(ref: string) { return `${(this.publicUrl ?? this.base).replace(/\/$/, '')}/tasks/${ref}`; }

  /** Reads the address and the token of the local sdlc server from its config. */
  static fromLocalConfig(home = process.env.SDLC_HOME ?? path.join(os.homedir(), '.sdlc')): SdlcExecutor {
    const file = path.join(home, 'config.yaml');
    if (!fs.existsSync(file)) throw new Error(`sdlc config not found: ${file}`);
    const cfg = YAML.parse(fs.readFileSync(file, 'utf8')) as { server?: { host?: string; port?: number; token?: string; public_url?: string } };
    const host = !cfg.server?.host || cfg.server.host === '0.0.0.0' ? '127.0.0.1' : cfg.server.host;
    if (!cfg.server?.token) throw new Error('sdlc config has no server token yet: start sdlc once');
    return new SdlcExecutor(process.env.SDLC_SERVER ?? `http://${host}:${cfg.server.port ?? 7337}`, cfg.server.token, undefined, cfg.server.public_url ?? null);
  }

  /** Brings the base branch from origin into the clone sdlc works from. Best effort: sdlc itself says when the branch is missing. Replaced in tests. */
  fetchBase: (repoPath: string, branch: string) => Promise<void> = async (repoPath, branch) => {
    if (!/^\w[\w./-]*$/.test(branch) || branch.includes('..')) return;
    await run('git', ['-C', repoPath, 'fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], { timeout: 120_000 }).catch(() => { /* offline, or no such branch */ });
  };

  private async call<T>(method: string, p: string, body?: unknown): Promise<T> {
    const r = await fetch(`${this.base}/api${p}`, { method, headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const j = await r.json().catch(() => ({})) as { error?: string };
    if (!r.ok) throw new ExecutorHttpError(`sdlc ${method} ${p}: ${j.error ?? r.status}`, r.status, j.error ?? null);
    return j as T;
  }

  async start(input: { repoPath: string; title: string; prompt?: string; pipeline?: string | null; baseBranch?: string | null; baseRemote?: string | null; review?: ReviewStart }) {
    if (input.review) {
      // a review of a pull request that is already there: no statement and no base. Without `publish` the run stops at the
      // review's checkpoint and a clean review does not approve the pull request on its own
      const { prNumber, reviewMode, publish } = input.review;
      const t = await this.call<SdlcTask>('POST', '/tasks', { repoPath: input.repoPath, title: input.title, pipeline: 'review-pr', prNumber, reviewMode, postReview: publish, approveOnClean: publish, ...(publish ? {} : { stopAfter: 'approve_result' }), modelOverrides: this.model ? { '*': { model: this.model } } : undefined });
      return { ref: t.id };
    }
    // another task's branch is local: no remote in front of it; the project's own branch is on the remote
    const base = input.baseBranch ? { baseBranch: input.baseBranch, baseRemote: input.baseRemote ?? null } : {};
    // a branch pushed after the clone was last fetched (today's integration branch) is not in it yet: sdlc would refuse it
    if (input.baseBranch && input.baseRemote === 'origin') await this.fetchBase(input.repoPath, input.baseBranch);
    const t = await this.call<SdlcTask>('POST', '/tasks', { repoPath: input.repoPath, prompt: input.prompt, title: input.title, pipeline: input.pipeline ?? undefined, ...base, modelOverrides: this.model ? { '*': { model: this.model } } : undefined });
    return { ref: t.id };
  }

  async state(ref: string): Promise<ExecutorState> {
    const r = await this.call<{ task: SdlcTask; openHil: SdlcHil[]; run?: SdlcRun | null; phaseRuns?: SdlcPhaseRun[] }>('GET', `/tasks/${ref}`);
    const s = r.task.status;
    const ok = ['pr_open', 'succeeded', 'merged'].includes(s);
    const terminal = ok || ['failed', 'aborted', 'closed'].includes(s);
    const review = [...(r.phaseRuns ?? [])].reverse().find((x) => x.phaseName === 'review' && x.structuredOutput)?.structuredOutput as ReviewOutcome | undefined;
    return { status: s, terminal, ok, prUrl: r.task.prUrl, branch: r.task.branch ?? null, url: `${this.base}/tasks/${ref}`, checkpoints: r.openHil.map((h) => ({ ref: h.id, kind: h.kind, title: h.title, summary: h.summary, payload: h.payload, allowed: h.allowedDecisions })), runStatus: r.run?.status ?? null, review: review ?? null };
  }

  async close(ref: string, opts: { closePr: boolean; deleteBranch: boolean }) { await this.call('POST', `/tasks/${ref}/close`, { closePr: opts.closePr, deleteBranch: opts.deleteBranch }); }

  /**
   * sdlc refuses a comment it has nowhere to deliver (skipping pull request comments, retrying a phase): the answer
   * itself is still wanted, so it goes again without the comment. The comment stays with the decision on the team's side.
   */
  async answer(checkpointRef: string, response: CheckpointResponse) {
    try { await this.call('POST', `/hil/${checkpointRef}/respond`, response); }
    catch (e) {
      if (!response.comment || !/comment is not delivered|to carry the comment/.test(e instanceof Error ? e.message : '')) throw e;
      const { comment: _dropped, ...bare } = response;
      await this.call('POST', `/hil/${checkpointRef}/respond`, bare);
    }
  }

  async rework(ref: string, text: string) { await this.call('POST', `/tasks/${ref}/request-changes`, { text }); }

  async land(ref: string, method?: 'merge' | 'squash' | 'rebase') { await this.call('POST', `/tasks/${ref}/land`, method ? { method } : {}); }
  async abort(ref: string) { await this.call('POST', `/tasks/${ref}/abort`, {}); }
  async quota() {
    const q = (await this.call<{ quota: { fiveHour: { utilization: number; resetsAt: string | null } | null; sevenDay: { utilization: number; resetsAt: string | null } | null } | null }>('GET', '/quota')).quota;
    const windows = [['5 часов', q?.fiveHour], ['7 дней', q?.sevenDay]].filter((w): w is [string, { utilization: number; resetsAt: string | null }] => !!w[1]);
    if (!windows.length) return null;
    const [window, w] = windows.sort((a, b) => b[1].utilization - a[1].utilization)[0]!;
    return { used: w.utilization, window, resetsAt: w.resetsAt };
  }
  async say(ref: string, text: string) { return (await this.call<{ deliveredTo?: string }>('POST', `/tasks/${ref}/inject`, { text })).deliveredTo === 'session' ? 'now' as const : 'later' as const; }
  async pause(ref: string) { await this.call('POST', `/tasks/${ref}/pause`, {}); }
  async resume(ref: string) { await this.call('POST', `/tasks/${ref}/resume`, {}); }
  async running() { return (await this.call<{ tasks: SdlcTask[] }>('GET', '/tasks')).tasks.filter((t) => t.status === 'running' || t.status === 'created').length; }
}

const DECISION_LABELS: Record<string, string> = {
  approve: 'Одобрить', request_changes: 'Вернуть на доработку', abort: 'Прервать задачу', answer: 'Ответить',
  retry: 'Повторить фазу', resume: 'Продолжить', skip: 'Пропустить', allow: 'Разрешить', allow_session: 'Разрешить на сессию', deny: 'Запретить',
};

const KIND_TITLES: Record<string, string> = {
  refine_prompt: 'уточнение постановки', approve_plan: 'план', approve_result: 'результат', question: 'вопрос исполнителя', escalation: 'сбой фазы', pr_feedback: 'замечания к PR',
};

/** Answers that send work back to be changed: a review of somebody else's pull request has none of its own. */
const NO_REVIEW_FIX = ['fix', 'request_changes'];
/** Executor states in which a review's run is over. Its pull request is open from the very start, so `pr_open` says nothing about the run. */
const REVIEW_OVER = ['failed', 'aborted', 'closed', 'merged'];
const REVIEW_NO_FIX = 'у ревью чужого PR нет реализации, fix не поддерживается';

export interface AnswerProposal extends CheckpointResponse {
  rationale: string; confidence: number; klass: DecisionClass; reversible: boolean; importance: 'low' | 'medium' | 'high';
  proposedPivotal: boolean; proposedDecider: Decider;
}

/** Keeps team tasks in step with the executor and turns its checkpoints into decisions of the team. */
const run = promisify(execFile);

/** Workspace, repository and number of a Bitbucket Cloud pull request link; null for any other link. */
type BitbucketPull = {
  state?: string; created_on?: string; destination?: { branch?: { name?: string } }; source?: { commit?: { hash?: string }; branch?: { name?: string } };
  participants?: { role?: string; approved?: boolean; user?: { uuid?: string } }[];
};
type BitbucketComment = { id?: number; parent?: { id?: number }; user?: { uuid?: string }; deleted?: boolean; pending?: boolean; resolution?: unknown };
type BitbucketActivity = { update?: { date?: string; source?: { commit?: { hash?: string } } }; approval?: { date?: string; user?: { uuid?: string } } };
/** One commit hash names the other: Bitbucket shortens them differently in different places. */
const sameCommit = (a: string | undefined, b: string | undefined) => !!a && !!b && Math.min(a.length, b.length) >= 7 && (a.startsWith(b) || b.startsWith(a));

export function bitbucketPr(url: string): { workspace: string; repo: string; id: number } | null {
  const m = /^https:\/\/bitbucket\.org\/([\w.-]+)\/([\w.-]+)\/pull-requests\/(\d+)(?:[/?#].*)?$/.exec(url);
  return m ? { workspace: m[1]!, repo: m[2]!, id: Number(m[3]) } : null;
}

/** What to say in one line about a failed update: the lines that name the failure, not the decoration around them. */
export function whyFailed(output: string): string {
  const lines = output.split('\n').map((l) => l.trim()).filter((l) => /[\p{L}\d]{3}/u.test(l));
  const named = lines.filter((l) => /^(FAIL|✗|×|Error\b|error\b|!!|npm ERR|fatal:)/.test(l));
  return [...new Set(named.length ? named : lines.slice(-2))].slice(0, 4).join(' · ').slice(0, 400) || 'причина в выводе не названа';
}

export class ExecutorSync {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  /** Tasks whose repeated question about the same comments was already mentioned in the feed. */
  private repeated = new Set<string>();
  constructor(private team: Team, public executors: Record<string, Executor>) {}

  /** The command that brings the executor itself up to date (AYA_EXECUTOR_UPDATE). Without it the update is not offered. */
  updateCommand: string | null = process.env.AYA_EXECUTOR_UPDATE?.trim() || null;
  /** Runs the update command and returns the end of what it printed. Replaced in tests. */
  runUpdate: (command: string) => Promise<{ ok: boolean; output: string }> = async (command) => {
    const tail = (x: string) => x.replace(/\u001b\[[0-9;]*m/g, '').trim().split('\n').slice(-60).join('\n').slice(-5000);
    try { const r = await run('bash', ['-lc', command], { timeout: 30 * 60_000, maxBuffer: 64 * 1024 * 1024 }); return { ok: true, output: tail(`${r.stdout}\n${r.stderr}`) }; }
    catch (e) { const x = e as { stdout?: string; stderr?: string; message?: string }; return { ok: false, output: tail(`${x.stdout ?? ''}\n${x.stderr ?? ''}`) || String(x.message ?? e) }; }
  };
  private updating = false;
  /** When each undelivered answer was last tried again. */
  private answerTriedAt = new Map<string, number>();
  answerRetryMs = 5 * 60_000;

  /** Percent of the model quota to keep unspent (AYA_QUOTA_RESERVE). Without it the quota is not watched. */
  quotaReserve: number | null = Number(process.env.AYA_QUOTA_RESERVE) > 0 ? Number(process.env.AYA_QUOTA_RESERVE) : null;
  /** How often the quota is read. */
  quotaEveryMs = 60_000;
  private quotaCheckedAt = 0;
  /** The hold that is on because the reserve was reached: what was used, and which runs were paused for it. */
  quotaHold(): { at: string; used: number; window: string; resetsAt: string | null; paused: { taskId: string; ref: string }[] } | null { const v = this.team.db.setting('quota.hold'); return v ? JSON.parse(v) : null; }

  /**
   * Keeps a reserve of the model quota. When what is left falls to the reserve, the running work of the executor is
   * paused and the agents stop taking turns (a direct word of the owner still gets through); when the window resets,
   * the paused work continues. Plain code on a timer: watching the quota must not spend it.
   */
  private async guardQuota(): Promise<void> {
    if (this.quotaReserve == null || Date.now() - this.quotaCheckedAt < this.quotaEveryMs) return;
    this.quotaCheckedAt = Date.now();
    const { team } = this;
    const source = Object.values(this.executors).find((e) => e.quota);
    let q: Awaited<ReturnType<NonNullable<Executor['quota']>>> = null;
    try { q = await source?.quota?.() ?? null; } catch { return; }
    if (!q) return;
    const limit = 100 - this.quotaReserve; const hold = this.quotaHold();
    const until = (at: string | null) => (at ? ` до ${at.slice(0, 16).replace('T', ' ')} UTC` : '');
    if (q.used >= limit) {
      // also what started running after the hold began
      const paused = hold?.paused ?? [];
      for (const t of team.db.all<Task>('tasks', "executor_ref IS NOT NULL AND status = 'in_progress' AND executor_status = 'running'")) {
        if (paused.some((x) => x.taskId === t.id)) continue;
        try { const e = this.forProject(t.projectId); if (!e.pause) continue; await e.pause(t.executorRef!); paused.push({ taskId: t.id, ref: t.executorRef! }); } catch { /* finished meanwhile, or cannot be paused */ }
      }
      if (!hold) team.emit({ type: 'quota.hold', actor: SYSTEM, summary: `Квота Claude: использовано ${q.used}% (окно ${q.window}), оставляем запас ${this.quotaReserve}%. Работа исполнителя (задач: ${paused.length}) и ходы агентов на паузе${until(q.resetsAt)}`, payload: { ...q, paused: paused.length } });
      if (!hold || paused.length !== hold.paused.length) team.db.setSetting('quota.hold', JSON.stringify({ at: hold?.at ?? now(), ...q, paused }));
      return;
    }
    if (!hold) return;
    let resumed = 0;
    for (const x of hold.paused) { const t = team.db.get<Task>('tasks', x.taskId); if (!t) continue; try { await this.forProject(t.projectId).resume?.(x.ref); resumed++; } catch { /* stopped or finished meanwhile */ } }
    team.db.setSetting('quota.hold', '');
    team.emit({ type: 'quota.released', actor: SYSTEM, summary: `Квота Claude снова доступна (использовано ${q.used}%): пауза снята, продолжено задач исполнителя — ${resumed} из ${hold.paused.length}`, payload: { ...q, resumed } });
    // the agents take their queued turns again; the tech leads look at what was paused
    for (const p of team.db.all<{ id: string }>('projects', "status = 'active'")) { const lead = team.lead(p.id); if (lead) team.wake(lead.id, 'quota_released', { used: q.used, resumed, paused: hold.paused.filter((x) => team.db.get<Task>('tasks', x.taskId)?.projectId === p.id).map((x) => x.taskId) }, `quota:${hold.at}:${p.id}`); }
  }

  /** The update an agent asked for and that waits for the executor to be idle. */
  pendingUpdate(): { projectId: string; agentId: string; at: string } | null { const v = this.team.db.setting('executor.update_pending'); return v ? JSON.parse(v) : null; }

  /**
   * An agent asks to bring the executor up to date after its code changed. Nothing runs here: the update starts on the
   * next pass. It does not wait for the executor to fall idle (with work always in flight it never would): the update
   * restarts the executor only after its build and tests pass, and the tasks in flight resume by themselves.
   */
  requestUpdate(agentId: string): string {
    if (!this.updateCommand) throw new TeamError('обновление исполнителя здесь не настроено: скажи об этом владельцу');
    const a = this.team.agent(agentId);
    if (this.updating) return 'Обновление уже идёт, результат придёт отдельным сообщением.';
    if (this.pendingUpdate()) return 'Обновление уже запрошено и скоро начнётся. Результат придёт отдельным сообщением.';
    this.team.db.setSetting('executor.update_pending', JSON.stringify({ projectId: a.projectId, agentId, at: now() }));
    this.team.emit({ type: 'executor.update_requested', projectId: a.projectId, actor: { kind: 'agent', id: agentId }, summary: `${a.alias} просит обновить исполнителя` });
    return 'Запрошено. Обновление начнётся в ближайшие минуты; идущие задачи исполнителя после перезапуска продолжатся сами. Результат придёт тебе отдельным сообщением. Ничего больше делать не нужно, повторно не запрашивай.';
  }

  /** Runs the requested update. One attempt: a failed update is reported, not repeated. */
  private async maybeUpdate(): Promise<void> {
    const p = this.pendingUpdate(); if (!p || this.updating || !this.updateCommand) return;
    const { team } = this;
    this.updating = true;
    team.emit({ type: 'executor.update_started', projectId: p.projectId, actor: SYSTEM, summary: 'Обновляем исполнителя; его задачи после перезапуска продолжатся сами' });
    try {
      const r = await this.runUpdate(this.updateCommand);
      team.db.setSetting('executor.update_pending', '');
      team.emit({ type: r.ok ? 'executor.updated' : 'executor.update_failed', projectId: p.projectId, actor: SYSTEM, summary: r.ok ? 'Исполнитель обновлён и перезапущен' : `Обновление исполнителя не прошло, повторять не будем: ${whyFailed(r.output)}`, payload: { ok: r.ok, output: r.output } });
      if (team.db.get('agents', p.agentId)) team.wake(p.agentId, 'executor_updated', { ok: r.ok, output: r.output }, `upd:${p.at}`);
    } finally { this.updating = false; }
  }

  /** Merges a pull request on GitHub under the project's account. Replaced in tests. */
  mergePr: (url: string, method: 'merge' | 'squash' | 'rebase', ghUser: string | null) => Promise<void> = async (url, method, ghUser) => {
    const bb = bitbucketPr(url);
    if (bb) return this.mergeBitbucket(bb, method);
    if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/.test(url)) throw new TeamError(`не похоже на ссылку на PR: ${url}`);
    const env = { ...process.env };
    if (ghUser) { const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim(); if (!token) throw new TeamError(`нет доступа к GitHub под аккаунтом ${ghUser}`); env.GH_TOKEN = token; }
    try { await run('gh', ['pr', 'merge', url, `--${method}`], { timeout: 120_000, env }); }
    catch (e) { throw new TeamError(`GitHub не слил PR: ${((e as { stderr?: string }).stderr || (e instanceof Error ? e.message : String(e))).trim().slice(0, 400)}`); }
  };

  /** The branch a pull request goes to, as GitHub or Bitbucket Cloud has it. Replaced in tests. */
  prBase: (url: string, ghUser: string | null) => Promise<string | null> = async (url, ghUser) => {
    const bb = bitbucketPr(url);
    if (bb) return (await this.bitbucketPull(bb))?.destination?.branch?.name ?? null;
    const env = { ...process.env };
    if (ghUser) { const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim(); if (token) env.GH_TOKEN = token; }
    try { return (await run('gh', ['pr', 'view', url, '--json', 'baseRefName', '-q', '.baseRefName'], { timeout: 60_000, env })).stdout.trim() || null; } catch { return null; }
  };

  /** The branches of a pull request: where it comes from and where it goes. Replaced in tests. */
  prBranches: (url: string, ghUser: string | null) => Promise<{ from: string | null; to: string | null } | null> = async (url, ghUser) => {
    const bb = bitbucketPr(url);
    if (bb) { const pr = await this.bitbucketPull(bb); return pr ? { from: pr.source?.branch?.name ?? null, to: pr.destination?.branch?.name ?? null } : null; }
    const env = { ...process.env };
    if (ghUser) { const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim(); if (token) env.GH_TOKEN = token; }
    try { const v = JSON.parse((await run('gh', ['pr', 'view', url, '--json', 'headRefName,baseRefName'], { timeout: 60_000, env })).stdout) as { headRefName?: string; baseRefName?: string }; return { from: v.headRefName ?? null, to: v.baseRefName ?? null }; } catch { return null; }
  };

  /** Whether the reviewer approved the pull request, as GitHub or Bitbucket Cloud has it. Replaced in tests. */
  /**
   * The reviewer approved the pull request as it is now: an approval given before the last commits (fixes after the
   * review, say) does not count, the reviewer has to look again. An approval with remarks counts once every remark of a
   * reviewer is addressed: answered in its thread or resolved.
   */
  prApproved: (url: string, ghUser: string | null) => Promise<boolean> = async (url, ghUser) => {
    const bb = bitbucketPr(url);
    if (bb) {
      const pr = await this.bitbucketPull(bb); const head = pr?.source?.commit?.hash;
      const approvers = new Set((pr?.participants ?? []).filter((x) => x.role === 'REVIEWER' && x.approved && x.user?.uuid).map((x) => x.user!.uuid!));
      if (!pr || !head || !approvers.size) return false;
      const acts = await this.bitbucketActivity(bb); if (!acts) return false;
      // when the current head came: the earliest update that brought it, or the opening of the pull request
      const came = acts.filter((a) => sameCommit(a.update?.source?.commit?.hash, head) && a.update?.date).map((a) => Date.parse(a.update!.date!)).sort((x, y) => x - y)[0]
        ?? (pr.created_on ? Date.parse(pr.created_on) : NaN);
      if (Number.isNaN(came)) return false;
      if (!acts.some((a) => a.approval?.date && approvers.has(a.approval.user?.uuid ?? '') && Date.parse(a.approval.date) >= came)) return false;
      const reviewers = new Set((pr.participants ?? []).filter((x) => x.role === 'REVIEWER' && x.user?.uuid).map((x) => x.user!.uuid!));
      const comments = await this.bitbucketComments(bb); if (!comments) return false;
      const live = comments.filter((x) => !x.deleted && !x.pending);
      return live.filter((x) => !x.parent && reviewers.has(x.user?.uuid ?? '')).every((x) => !!x.resolution || live.some((r) => r.parent?.id === x.id && r.user?.uuid !== x.user?.uuid));
    }
    const env = { ...process.env };
    if (ghUser) { const token = (await run('gh', ['auth', 'token', '--user', ghUser], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim(); if (token) env.GH_TOKEN = token; }
    try {
      const v = JSON.parse((await run('gh', ['pr', 'view', url, '--json', 'reviewDecision,headRefOid,reviews'], { timeout: 60_000, env })).stdout) as { reviewDecision?: string; headRefOid?: string; reviews?: { state?: string; commit?: { oid?: string } }[] };
      if (!(v.reviewDecision === 'APPROVED' && !!v.reviews?.some((r) => r.state === 'APPROVED' && !!r.commit?.oid && r.commit.oid === v.headRefOid))) return false;
      const m = /github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/.exec(url); if (!m) return false;
      const q = 'query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100){nodes{isResolved comments(first:50){nodes{author{login}}}}}}}}';
      const g = JSON.parse((await run('gh', ['api', 'graphql', '-f', `query=${q}`, '-F', `o=${m[1]}`, '-F', `r=${m[2]}`, '-F', `n=${m[3]}`], { timeout: 60_000, env })).stdout) as
        { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: { isResolved?: boolean; comments?: { nodes?: { author?: { login?: string } }[] } }[] } } } } };
      const threads = g.data?.repository?.pullRequest?.reviewThreads?.nodes; if (!threads) return false;
      // a remark is addressed when its thread is resolved or somebody other than its author answered in it
      return threads.every((t) => t.isResolved || new Set((t.comments?.nodes ?? []).map((c) => c.author?.login)).size > 1);
    } catch { return false; }
  };

  /** All comments of a Bitbucket pull request; null when they cannot be read. */
  private async bitbucketComments(bb: { workspace: string; repo: string; id: number }): Promise<BitbucketComment[] | null> {
    const out: BitbucketComment[] = []; let path: string | null = `repositories/${bb.workspace}/${bb.repo}/pullrequests/${bb.id}/comments?pagelen=100`;
    try {
      for (let i = 0; path && i < 20; i++) {
        const r = await this.bitbucket(path); if (!r?.ok) return null;
        const page = (await r.json()) as { values?: BitbucketComment[]; next?: string };
        out.push(...(page.values ?? [])); path = page.next ? page.next.replace('https://api.bitbucket.org/2.0/', '') : null;
      }
      return out;
    } catch { return null; }
  }

  /** What happened in a Bitbucket pull request, newest first: pushes and approvals; null when it cannot be read. */
  private async bitbucketActivity(bb: { workspace: string; repo: string; id: number }): Promise<BitbucketActivity[] | null> {
    const out: BitbucketActivity[] = []; let path: string | null = `repositories/${bb.workspace}/${bb.repo}/pullrequests/${bb.id}/activity?pagelen=50`;
    try {
      for (let i = 0; path && i < 10; i++) {
        const r = await this.bitbucket(path); if (!r?.ok) return null;
        const page = (await r.json()) as { values?: BitbucketActivity[]; next?: string };
        out.push(...(page.values ?? [])); path = page.next ? page.next.replace('https://api.bitbucket.org/2.0/', '') : null;
      }
      return out;
    } catch { return null; }
  }

  /** A call to the Bitbucket Cloud API under the owner's key; null when the key is not set. */
  private async bitbucket(path: string, init: { method?: string; body?: unknown } = {}): Promise<Response | null> {
    const email = this.team.secret('BITBUCKET_EMAIL'); const token = this.team.secret('BITBUCKET_API_TOKEN');
    if (!email || !token) return null;
    return fetch(`https://api.bitbucket.org/2.0/${path}`, {
      method: init.method ?? 'GET', signal: AbortSignal.timeout(60_000),
      headers: { authorization: `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });
  }

  /** A Bitbucket pull request as the API has it, or null when it cannot be read. */
  private async bitbucketPull(bb: { workspace: string; repo: string; id: number }): Promise<BitbucketPull | null> {
    try { const r = await this.bitbucket(`repositories/${bb.workspace}/${bb.repo}/pullrequests/${bb.id}`); return r?.ok ? (await r.json()) as BitbucketPull : null; } catch { return null; }
  }

  /** Merges a Bitbucket Cloud pull request: a merge commit or a squash; Bitbucket has no rebase merge. A merge it finishes later is waited for. */
  private async mergeBitbucket(bb: { workspace: string; repo: string; id: number }, method: 'merge' | 'squash' | 'rebase'): Promise<void> {
    if (method === 'rebase') throw new TeamError('Bitbucket не сливает PR через rebase: укажи method merge или squash');
    const path = `repositories/${bb.workspace}/${bb.repo}/pullrequests/${bb.id}`;
    const r = await this.bitbucket(`${path}/merge`, { method: 'POST', body: { merge_strategy: method === 'squash' ? 'squash' : 'merge_commit', close_source_branch: true } });
    if (!r) throw new TeamError('нет ключа Bitbucket (BITBUCKET_EMAIL, BITBUCKET_API_TOKEN): слить PR нельзя, скажи владельцу');
    if (r.status === 202) {
      // a long merge runs on Bitbucket's side: its result is seen on the pull request
      for (let i = 0; i < 30; i++) { await new Promise((ok) => setTimeout(ok, 3000)); const pr = await this.bitbucketPull(bb); if (pr?.state === 'MERGED') return; }
      throw new TeamError('Bitbucket принял слияние, но за 90 секунд PR так и не слит: проверь его состояние позже');
    }
    if (!r.ok) {
      const body = await r.text().catch(() => '');
      let why = body; try { why = (JSON.parse(body) as { error?: { message?: string } }).error?.message ?? body; } catch { /* not JSON */ }
      throw new TeamError(`Bitbucket не слил PR: ${r.status} ${why.trim().slice(0, 400)}`);
    }
  }

  /** `owner/name` of the GitHub or Bitbucket repository a working copy comes from. Replaced in tests. */
  repoSlug: (repoPath: string) => Promise<string | null> = async (repoPath) => {
    const url = (await run('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], { timeout: 15_000 }).catch(() => ({ stdout: '' }))).stdout.trim();
    return /(?:github\.com|bitbucket\.org)[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(url)?.[1] ?? null;
  };

  /**
   * Merges a pull request the team did not make itself (the owner or another agent opened it), on the owner's word.
   * Only where the owner delegated merging to the tech lead, and only in a repository of the agent's own project.
   */
  async landPr(agentId: string, prUrl: string, why: string, method?: 'merge' | 'squash' | 'rebase'): Promise<string> {
    const { team } = this; const a = team.agent(agentId); const p = team.project(a.projectId);
    if (p.mergeBy !== 'techlead') throw new TeamError('владелец не делегировал слияние в этом проекте: сливает он сам');
    const bb = bitbucketPr(prUrl.trim());
    const slug = bb ? `${bb.workspace}/${bb.repo}` : /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(prUrl.trim())?.[1];
    if (!slug) throw new TeamError(`не похоже на ссылку на PR: ${prUrl}`);
    const slugs = (await Promise.all(team.repos(p).map((r) => this.repoSlug(r.path)))).filter((x): x is string => !!x).map((x) => x.toLowerCase());
    if (!slugs.includes(slug.toLowerCase())) throw new TeamError(`репозиторий ${slug} не входит в этот проект: слить PR в нём отсюда нельзя`);
    const ours = team.db.one<Task>('tasks', 'project_id = ? AND pr_url = ? AND merged = 0', p.id, prUrl.trim());
    if (ours) throw new TeamError(`это PR задачи команды «${ours.title}» (${ours.id}): сливай её через task_land`);
    const into = await this.prBranches(prUrl.trim(), p.ghUser);
    const repoOf = (await Promise.all(team.repos(p).map(async (r) => ({ r, s: (await this.repoSlug(r.path))?.toLowerCase() })))).find((x) => x.s === slug.toLowerCase())?.r;
    // a branch merged into after the reviewer approved takes this pull request only with the approval of its last version, remarks addressed
    if (repoOf && into?.to && team.reviewedBranches(p.id).includes(`${repoOf.name}:${into.to}`) && !(await this.prApproved(prUrl.trim(), p.ghUser)))
      throw new TeamError(`в ${repoOf.name}:${into.to} сливают только PR, который ревьюер одобрил в последней версии, и когда на все его замечания ответили: у этого PR такого одобрения нет`);
    await this.mergePr(prUrl.trim(), method ?? p.mergeMethod, p.ghUser);
    // an integration branch merged into its repository's branch is over
    if (repoOf && into?.to && into.to === repoOf.baseBranch && team.integrationBranch(p.id, repoOf.name, into.from)) team.closeIntegrationBranch(p.id, repoOf.name, into.from!, { kind: 'agent', id: agentId });
    team.emit({ type: 'pr.landed', projectId: p.id, actor: { kind: 'agent', id: agentId }, summary: `${a.alias} слил PR не команды: ${prUrl.trim()} — ${why.trim().slice(0, 200)}`, payload: { prUrl: prUrl.trim(), why } });
    return 'PR слит.';
  }

  /** Where the owner opens the executor's side of a task, when the executor has an interface of its own. */
  pageUrl(t: Pick<Task, 'projectId' | 'executorRef'>): string | null { try { return t.executorRef ? this.forProject(t.projectId).pageUrl?.(t.executorRef) ?? null : null; } catch { return null; } }

  private forProject(projectId: string): Executor {
    const p = this.team.project(projectId); const e = this.executors[p.executor];
    if (!e) throw new TeamError(`исполнитель «${p.executor}» не подключён`);
    return e;
  }
  checkpoint(id: string): Checkpoint { const c = this.team.db.get<Checkpoint>('checkpoints', id); if (!c) throw new TeamError(`чекпоинт ${id} не найден`, 404); return c; }
  checkpoints(projectId?: string, status?: string): Checkpoint[] {
    const where: string[] = []; const params: string[] = [];
    if (projectId) { where.push('project_id = ?'); params.push(projectId); }
    if (status) { where.push('status = ?'); params.push(status); }
    return this.team.db.all<Checkpoint>('checkpoints', `${where.join(' AND ') || '1=1'} ORDER BY created_at DESC`, ...params);
  }

  /** Take a task back from the executor: the run is dropped for good and the task stays with its developer, to be done directly or started again. */
  /** Work on a task that is no longer needed stops at the executor too: a run left waiting for an answer would go on once somebody answers it. */
  async release(taskId: string, why: string): Promise<void> {
    const t = this.team.task(taskId);
    if (!t.executorRef || t.merged || (t.executorKind === 'review' ? REVIEW_OVER : ['failed', 'aborted', 'closed', 'merged', 'pr_open', 'succeeded']).includes(t.executorStatus ?? '')) return;
    try { await this.stop(taskId, SYSTEM, why); }
    catch (e) { this.team.emit({ type: 'executor.error', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Не удалось остановить запуск исполнителя по «${t.title}»: ${e instanceof Error ? e.message : String(e)}` }); }
  }

  async stop(taskId: string, by: string | Actor, why: string): Promise<Task> {
    const { team } = this; const t = team.task(taskId); const p = team.project(t.projectId);
    if (!t.executorRef || (t.executorKind === 'review' ? REVIEW_OVER : ['failed', 'aborted', 'closed', 'merged', 'pr_open']).includes(t.executorStatus ?? '')) throw new TeamError('у задачи нет идущего запуска исполнителя');
    const ex = this.forProject(p.id);
    if (!ex.abort) throw new TeamError('этот исполнитель не умеет прерывать запуск');
    const dropped = t.executorRef;
    team.db.update('tasks', t.id, { executorRef: null, executorStatus: null, updatedAt: now() });
    try { await ex.abort(dropped); } catch (e) { team.db.update('tasks', t.id, { executorRef: dropped, executorStatus: t.executorStatus }); throw e; }
    for (const cp of team.db.all<Checkpoint>('checkpoints', "task_id = ? AND status IN ('open','proposed')", t.id)) {
      team.db.update('checkpoints', cp.id, { status: 'gone' });
      if (cp.decisionId) { const d = team.decisions.get(cp.decisionId); if (d.status !== 'resolved' && d.status !== 'cancelled') team.decisions.cancel(d.id, SYSTEM, 'запуск исполнителя остановлен'); }
    }
    team.emit({ type: 'executor.aborted', projectId: p.id, actor: typeof by === 'string' ? { kind: 'agent', id: by } : by, taskId: t.id, summary: `Запуск исполнителя по «${t.title}» остановлен (${dropped}): ${why.slice(0, 200)}`, payload: { ref: dropped, why } });
    return team.task(t.id);
  }

  /** Hand a task to the executor. Only after the intake check has passed. */
  async start(taskId: string, agentId: string, prompt: string, pipeline?: string | null, repoName?: string | null, opts: { workBase?: string | null; restart?: boolean } = {}): Promise<Task> {
    // team.task() lays the owner's pause over the row (its own or its ticket's): a raw db.get<Task> would carry none
    const { team } = this; let t = team.task(taskId); const p = team.project(t.projectId);
    if (t.pausedReason) throw new TeamError(`задача на паузе у владельца: ${t.pausedReason}. Не запускай её, пока владелец не снимет паузу`);
    if (opts.workBase?.trim() && opts.workBase.trim() !== t.workBase) { team.updateTask(t.id, { workBase: opts.workBase.trim() }, { kind: 'agent', id: agentId }); t = team.task(t.id); }
    // the run went the wrong way (a wrong base, a wrong statement): it is dropped and the work starts over
    const restarted = opts.restart ? await this.dropRun(t, agentId) : false;
    if (restarted) t = team.task(t.id);
    if (!t.intake?.ready) throw new TeamError('сначала входной контроль: вызови task_intake и закрой пробелы, потом запускай исполнителя');
    // a run that failed or was aborted may be started again; a live one may not
    const dead = restarted || ['failed', 'aborted', 'closed'].includes(t.executorStatus ?? '');
    if (t.executorRef && !dead) throw new TeamError(`задача уже у исполнителя (${t.executorRef})`);
    if (!team.isReady(t) && !(dead && (t.status === 'blocked' || t.status === 'in_progress'))) throw new TeamError('задача заблокирована зависимостями или уже не открыта');
    const repo = team.repoFor(p, repoName ?? t.repo); const many = team.repos(p).length > 1;
    if (team.isClosedBranch(p.id, repo.name, t.workBase)) throw new TeamError(`ветка ${t.workBase} в ${repo.name} уже влита в ${repo.baseBranch ?? 'основную ветку'} и закрыта: в неё больше ничего не кладём. Начни работу от ${repo.baseBranch ?? 'основной ветки'} (base_branch пустой), у задачи будет своя ветка с новым именем`);
    const base = team.stackBase(t);
    if (base === undefined) throw new TeamError('задача зависит от нескольких незавершённых задач, которые не выстроены в цепочку: подожди, пока хотя бы одна из них будет слита');
    if (base && !base.branch) throw new TeamError(`у задачи-зависимости «${base.title}» ещё не известна ветка: повтори позже`);
    // work stacks on the branch of the task it depends on only inside one repository
    const stack = base && (!many || base.repo === repo.name) ? base : null;
    const { ref } = await this.forProject(p.id).start({ repoPath: repo.path, title: t.title, prompt, pipeline: pipeline ?? p.pipeline, baseBranch: stack?.branch ?? t.workBase ?? repo.baseBranch ?? null, baseRemote: stack ? null : t.workBase || repo.baseBranch ? 'origin' : null });
    team.db.update('tasks', t.id, { executorRef: ref, executorStatus: 'created', repo: many ? repo.name : t.repo, baseTaskId: stack?.id ?? null, staleBase: false, branch: null, ...(t.executorKind ? { executorKind: null, reviewPr: null, reviewOutcome: null } : {}), updatedAt: now() });
    if (stack) team.emit({ type: 'executor.stacked', projectId: p.id, actor: SYSTEM, taskId: t.id, summary: `«${t.title}» стартует от ветки задачи «${stack.title}» (${stack.branch})`, payload: { baseTaskId: stack.id, baseBranch: stack.branch } });
    team.emit({ type: 'executor.started', projectId: p.id, actor: { kind: 'agent', id: agentId }, taskId: t.id, summary: `«${t.title}» ${dead ? 'заново ' : ''}передана исполнителю (${p.executor}: ${ref})`, payload: { ref, pipeline: pipeline ?? p.pipeline } });
    team.setTaskStatus(t.id, 'in_progress', { kind: 'agent', id: agentId });
    return team.task(t.id);
  }

  /**
   * The run went the wrong way (a wrong base, a wrong statement): it is dropped so that a new one can start. Does
   * nothing for a task without a live run. Returns whether a run was dropped.
   */
  private async dropRun(t: Task, agentId: string): Promise<boolean> {
    const { team } = this;
    if (!t.executorRef || (t.executorKind === 'review' ? REVIEW_OVER : ['failed', 'aborted', 'closed', 'merged', 'pr_open']).includes(t.executorStatus ?? '')) return false;
    const ex = this.forProject(t.projectId);
    if (!ex.abort) throw new TeamError('этот исполнитель не умеет прерывать запуск');
    const dropped = t.executorRef;
    // the task lets go of the dropped run first: nothing must read its end as a failure of the task while it is being aborted and the new one started
    team.db.update('tasks', t.id, { executorRef: null, executorStatus: null, updatedAt: now() });
    try { await ex.abort(dropped); } catch (e) { team.db.update('tasks', t.id, { executorRef: dropped, executorStatus: t.executorStatus }); throw e; }
    for (const cp of team.db.all<Checkpoint>('checkpoints', "task_id = ? AND status IN ('open','proposed')", t.id)) {
      team.db.update('checkpoints', cp.id, { status: 'gone' });
      if (cp.decisionId) { const d = team.decisions.get(cp.decisionId); if (d.status !== 'resolved' && d.status !== 'cancelled') team.decisions.cancel(d.id, SYSTEM, 'запуск исполнителя прерван и начат заново'); }
    }
    team.emit({ type: 'executor.aborted', projectId: t.projectId, actor: { kind: 'agent', id: agentId }, taskId: t.id, summary: `Запуск исполнителя по «${t.title}» прерван, чтобы начать заново (${dropped})`, payload: { ref: dropped } });
    return true;
  }

  /**
   * Hand the executor a review of a pull request somebody else opened. Nothing is written and, unless `publish`, nothing
   * goes to GitHub: the result comes back as the review's checkpoint and stays with the task. The task never has work of
   * its own to land: the pull request and its branch are the author's.
   */
  async review(taskId: string, agentId: string, input: { prNumber: number; reviewMode?: 'conceptual' | 'line'; publish?: boolean; repoName?: string | null; restart?: boolean }): Promise<Task> {
    // team.task() lays the owner's pause over the row (its own or its ticket's): a raw db.get<Task> would carry none
    const { team } = this; let t = team.task(taskId); const p = team.project(t.projectId);
    if (t.pausedReason) throw new TeamError(`задача на паузе у владельца: ${t.pausedReason}. Не запускай её, пока владелец не снимет паузу`);
    const restarted = input.restart ? await this.dropRun(t, agentId) : false;
    if (restarted) t = team.task(t.id);
    // a run that failed or was aborted may be started again; a live one may not
    const dead = restarted || (t.executorKind === 'review' ? REVIEW_OVER : ['failed', 'aborted', 'closed']).includes(t.executorStatus ?? '');
    if (t.executorRef && !dead) throw new TeamError(`задача уже у исполнителя (${t.executorRef})`);
    if (!team.isReady(t) && !(dead && (t.status === 'blocked' || t.status === 'in_progress'))) throw new TeamError('задача заблокирована зависимостями или уже не открыта');
    const repo = team.repoFor(p, input.repoName ?? t.repo); const many = team.repos(p).length > 1;
    const review: ReviewStart = { prNumber: input.prNumber, reviewMode: input.reviewMode ?? 'line', publish: input.publish ?? false };
    let ref: string;
    try { ({ ref } = await this.forProject(p.id).start({ repoPath: repo.path, title: t.title, review })); }
    catch (e) {
      // the executor already reviews this pull request (an open task of its own follows it): its words go to the agent as they are, and nothing is closed
      if (e instanceof ExecutorHttpError && e.status === 409) throw new TeamError(`исполнитель не начал ревью PR #${review.prNumber}: ${e.detail ?? e.message}`, 409);
      throw e;
    }
    team.db.update('tasks', t.id, { executorRef: ref, executorStatus: 'created', executorKind: 'review', reviewPr: review.prNumber, reviewOutcome: null, repo: many ? repo.name : t.repo, prUrl: null, branch: null, baseTaskId: null, staleBase: false, updatedAt: now() });
    team.emit({ type: 'executor.started', projectId: p.id, actor: { kind: 'agent', id: agentId }, taskId: t.id, summary: `Ревью PR #${review.prNumber} по «${t.title}» ${dead ? 'заново ' : ''}передано исполнителю (${p.executor}: ${ref})${review.publish ? ', с публикацией на GitHub' : ', без публикации'}`, payload: { ref, pipeline: 'review-pr', prNumber: review.prNumber, reviewMode: review.reviewMode, publish: review.publish } });
    team.setTaskStatus(t.id, 'in_progress', { kind: 'agent', id: agentId });
    return team.task(t.id);
  }

  /**
   * A review is finished: what it found is kept, the executor's task is closed without touching the pull request or its
   * branch (they are the author's), and the task is done. There is nothing to verify or accept: no work was made.
   */
  private async finishReview(t: Task, st: ExecutorState): Promise<void> {
    const { team } = this;
    const outcome = st.review ?? null; const merged = st.status === 'merged';
    team.db.update('tasks', t.id, { reviewOutcome: outcome, updatedAt: now() });
    // a merged task is already finished at sdlc, and sdlc does not close one
    if (!merged) try {
      const ex = this.forProject(t.projectId);
      if (!ex.close) throw new Error('этот исполнитель не умеет закрывать задачу');
      await ex.close(t.executorRef!, { closePr: false, deleteBranch: false });
      team.db.update('tasks', t.id, { executorStatus: 'closed', updatedAt: now() });
    } catch (e) {
      team.emit({ type: 'executor.error', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Ревью PR #${t.reviewPr} закончено, но задачу исполнителя закрыть не удалось (${t.executorRef}): ${e instanceof Error ? e.message : String(e)}`, payload: { ref: t.executorRef } });
    }
    team.emit({ type: 'executor.review_finished', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Ревью PR #${t.reviewPr} по «${t.title}» закончено: ${outcome ? `${outcome.verdict}, замечаний ${outcome.findings?.length ?? 0}` : 'итог ревью исполнитель не отдал'}`, payload: { prNumber: t.reviewPr, verdict: outcome?.verdict ?? null, findings: outcome?.findings?.length ?? 0 } });
    team.setTaskStatus(t.id, 'done', SYSTEM, merged ? 'review finished: the PR was merged on GitHub' : 'review finished');
    const who = t.assigneeId ?? team.lead(t.projectId)?.id;
    if (who) team.wake(who, 'executor_finished', { taskId: t.id, status: st.status, review: true, prNumber: t.reviewPr, ...(merged ? { prMerged: true } : {}) }, `fin:${t.id}`);
  }

  /** One pass: statuses, new checkpoints, finished work. */
  async sync(): Promise<void> {
    if (this.busy) return; this.busy = true;
    try {
      const { team } = this;
      // a task is followed while the executor may still ask about it: at work, and after that until its pull request is merged (reviewers' comments come to the executor then)
      // a finished review is not followed: its executor's task is closed, and new commits in the pull request are not the team's work
      for (const t of team.db.all<Task>('tasks', "executor_ref IS NOT NULL AND (status = 'in_progress' OR (status IN ('verify','done') AND merged = 0)) AND NOT (executor_kind IS 'review' AND status = 'done')")) {
        if (team.project(t.projectId).status !== 'active') continue;
        let st: ExecutorState;
        try { st = await this.forProject(t.projectId).state(t.executorRef!); }
        catch (e) { team.emit({ type: 'executor.error', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Исполнитель не отвечает: ${e instanceof Error ? e.message : String(e)}` }); continue; }
        // the executor asks again about the very comments the team already decided to leave as they are: it gets the same answer.
        // Some executors ask so after every such answer, so this is said once and then stays out of the feed.
        const fresh = st.checkpoints.filter((c) => !team.db.one<Checkpoint>('checkpoints', 'executor_ref = ?', c.ref));
        if (fresh.length && fresh.length === st.checkpoints.length && fresh.every((c) => c.kind === 'pr_feedback' && this.sameFeedback(t.id, c.payload))) {
          try { for (const c of fresh) await this.forProject(t.projectId).answer(c.ref, { decision: 'skip', comment: 'Эти замечания уже рассмотрены, PR не меняем.' }); } catch { continue; }
          if (!this.repeated.has(t.id)) {
            this.repeated.add(t.id);
            team.emit({ type: 'checkpoint.repeated', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Исполнитель повторно спрашивает про уже рассмотренные замечания к PR («${t.title}»): отвечаем «пропустить», как в прошлый раз, и больше об этом не сообщаем` });
          }
          continue;
        }
        const review = t.executorKind === 'review';
        if (review) {
          // the pull request and the branch under review are somebody else's: they never become the task's own
          if (st.status !== t.executorStatus) {
            team.db.update('tasks', t.id, { executorStatus: st.status, updatedAt: now() });
            team.emit({ type: 'executor.status', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Исполнитель: ревью PR #${t.reviewPr} по «${t.title}» — ${st.status}`, payload: { status: st.status, prNumber: t.reviewPr, url: st.url } });
          }
        } else if (st.status !== t.executorStatus || (st.prUrl && st.prUrl !== t.prUrl) || (st.branch && st.branch !== t.branch)) {
          team.db.update('tasks', t.id, { executorStatus: st.status, prUrl: st.prUrl ?? t.prUrl, branch: st.branch ?? t.branch, updatedAt: now() });
          team.emit({ type: 'executor.status', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Исполнитель: «${t.title}» — ${st.status}`, payload: { status: st.status, prUrl: st.prUrl, url: st.url } });
        }
        const open = new Set(st.checkpoints.map((c) => c.ref));
        for (const c of st.checkpoints) {
          if (team.db.one<Checkpoint>('checkpoints', 'executor_ref = ?', c.ref)) continue;
          const cp: Checkpoint = { id: newId('c'), projectId: t.projectId, taskId: t.id, executorRef: c.ref, kind: c.kind, title: c.title, summary: c.summary, payload: c.payload, allowed: c.allowed, status: 'open', decisionId: null, response: null, createdAt: now() };
          team.db.insert('checkpoints', cp);
          team.emit({ type: 'checkpoint.opened', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Чекпоинт исполнителя (${KIND_TITLES[c.kind] ?? c.kind}): «${t.title}»`, payload: { checkpointId: cp.id, kind: c.kind } });
          const lead = team.lead(t.projectId) ?? (t.assigneeId ? team.agent(t.assigneeId) : undefined);
          if (lead) team.wake(lead.id, 'checkpoint', { checkpointId: cp.id }, `cp:${cp.id}`);
        }
        // answered from outside (the owner in the executor's own UI): our pending decision is moot
        for (const cp of team.db.all<Checkpoint>('checkpoints', "task_id = ? AND status IN ('open','proposed')", t.id)) {
          if (open.has(cp.executorRef)) continue;
          team.db.update('checkpoints', cp.id, { status: 'gone' });
          if (cp.decisionId) { const d = team.decisions.get(cp.decisionId); if (d.status !== 'resolved' && d.status !== 'cancelled') team.decisions.cancel(d.id, SYSTEM, 'чекпоинт закрыт вне команды'); }
          team.emit({ type: 'checkpoint.gone', projectId: t.projectId, actor: SYSTEM, taskId: t.id, summary: `Чекпоинт «${cp.title}» закрыт вне команды`, payload: { checkpointId: cp.id } });
        }
        // the executor went back to work on a task that was already handed in (comments on the pull request): it is in progress again
        if (!review && t.status !== 'in_progress' && st.status === 'running') team.setTaskStatus(t.id, 'in_progress', SYSTEM, 'исполнитель дорабатывает по замечаниям к PR');
        // a review is finished when its run is over and nothing is asked: a review still going, or one waiting at its checkpoint, is not
        if (review) {
          if (t.status !== 'in_progress' || st.checkpoints.length) continue;
          // the author merged the pull request meanwhile: sdlc has finished its task on its own and follows the pull request no more
          if ((['pr_open', 'succeeded'].includes(st.status) && st.runStatus === 'succeeded') || st.status === 'merged') await this.finishReview(t, st);
          else if (st.terminal && !st.ok) { team.setTaskStatus(t.id, 'blocked', SYSTEM, `исполнитель: ${st.status}`); if (t.assigneeId) team.wake(t.assigneeId, 'executor_failed', { taskId: t.id, status: st.status }, `fail:${t.id}`); }
          continue;
        }
        // a finished run that still asks something is not finished for the team
        if (t.status === 'in_progress' && st.terminal && !st.checkpoints.length) {
          // with no human testers in the project the executor's own test phase is the acceptance
          if (st.ok) { const self = team.project(t.projectId).acceptance === 'executor'; team.setTaskStatus(t.id, self ? 'done' : 'verify', SYSTEM, `исполнитель: ${st.status}${self ? ', его проверка считается приёмкой' : ''}`); if (t.assigneeId) team.wake(t.assigneeId, 'executor_finished', { taskId: t.id, prUrl: st.prUrl, status: st.status }, `fin:${t.id}`); }
          else { team.setTaskStatus(t.id, 'blocked', SYSTEM, `исполнитель: ${st.status}`); if (t.assigneeId) team.wake(t.assigneeId, 'executor_failed', { taskId: t.id, status: st.status }, `fail:${t.id}`); }
        }
      }
      // an answer that is decided but did not reach the executor (it was down, or refused it) is tried again
      for (const cp of team.db.all<Checkpoint>('checkpoints', "status = 'proposed' AND decision_id IS NOT NULL")) {
        const d = team.decisions.get(cp.decisionId!);
        if (d.status !== 'resolved' || !d.chosen || (this.answerTriedAt.get(cp.id) ?? 0) > Date.now() - this.answerRetryMs) continue;
        this.answerTriedAt.set(cp.id, Date.now());
        try { await this.answerFromDecision(d); } catch { /* said once where the answer was first sent; tried again on a later pass */ }
      }
      team.decisions.escalateStale();
      team.nudgeStalled();
      await this.maybeUpdate();
      await this.guardQuota();
    } finally { this.busy = false; }
  }

  /** An earlier question about exactly these pull request comments that was answered "skip". */
  private sameFeedback(taskId: string, payload: unknown): Checkpoint | undefined {
    const ids = (p: unknown) => { const cs = (p as { comments?: { id?: string }[] } | null)?.comments; return Array.isArray(cs) && cs.length && cs.every((x) => x?.id) ? cs.map((x) => x.id!).sort().join('|') : null; };
    const key = ids(payload); if (!key) return undefined;
    return this.team.db.all<Checkpoint>('checkpoints', "task_id = ? AND kind = 'pr_feedback' AND status = 'answered'", taskId)
      .find((cp) => (cp.response as CheckpointResponse | null)?.decision === 'skip' && ids(cp.payload) === key);
  }

  /** Finished work goes back to the executor with a request: defects from the testers, or a base branch that moved. */
  /** Tells the executor something about work it is doing right now, without stopping it. */
  async say(taskId: string, agentId: string, text: string): Promise<'now' | 'later'> {
    const { team } = this; const t = team.task(taskId); const a = team.agent(agentId);
    if (a.projectId !== t.projectId) throw new TeamError('это задача другого проекта');
    if (t.takenOver) throw new TeamError('задачу забрал владелец, не трогай её');
    if (!t.executorRef || t.executorStatus !== 'running') throw new TeamError(`исполнитель сейчас не работает над этой задачей (${t.executorStatus ?? 'не запущена'}): на остановке ответь через checkpoint_answer, сданную работу верни через executor_rework`);
    const e = this.forProject(t.projectId); if (!e.say) throw new TeamError('этот исполнитель не принимает сообщений во время работы');
    const when = await e.say(t.executorRef, text.trim());
    team.emit({ type: 'executor.told', projectId: t.projectId, actor: { kind: 'agent', id: agentId }, taskId: t.id, summary: `${a.alias} → исполнитель («${t.title}»): ${text.replace(/\s+/g, ' ').trim().slice(0, 200)}`, payload: { text, when } });
    return when;
  }

  async rework(taskId: string, agentId: string, text: string): Promise<Task> {
    const { team } = this; const t = team.task(taskId);
    if (!t.executorRef) throw new TeamError('задача ещё не была у исполнителя: используй executor_start');
    if (t.executorKind === 'review') throw new TeamError(REVIEW_NO_FIX);
    if (t.status !== 'verify' && t.status !== 'blocked' && t.status !== 'in_progress') throw new TeamError(`задача в статусе ${t.status}: доработка невозможна`);
    const base = t.baseTaskId ? team.db.get<Task>('tasks', t.baseTaskId) : undefined;
    const full = t.staleBase && base?.branch ? `${text}\n\nБазовая ветка ${base.branch} изменилась после начала работы. Сначала подтяни её изменения в рабочую ветку (git merge ${base.branch}) и разреши конфликты.` : text;
    await this.forProject(t.projectId).rework(t.executorRef, full);
    team.db.update('tasks', t.id, { staleBase: false, executorStatus: 'running', updatedAt: now() });
    team.emit({ type: 'executor.rework', projectId: t.projectId, actor: { kind: 'agent', id: agentId }, taskId: t.id, summary: `«${t.title}» возвращена исполнителю на доработку`, payload: { text } });
    team.setTaskStatus(t.id, 'in_progress', { kind: 'agent', id: agentId }, 'доработка');
    return team.task(t.id);
  }

  /**
   * Merge a task's work. The owner may do it at any moment; the tech lead only when the owner delegated merging,
   * and only work the testers accepted. A stack is merged from the bottom up.
   */
  /** `method`: how to merge this one task when the usual way does not fit its base branch; the usual way otherwise. */
  async land(taskId: string, by: Actor, method?: 'merge' | 'squash' | 'rebase', decisionId?: string): Promise<Task> {
    const { team } = this; const t = team.task(taskId); const p = team.project(t.projectId);
    // the owner decided, about this very task, that it goes in before the testers: his word stands for their acceptance
    const word = decisionId ? this.ownerWordToLand(t, decisionId) : null;
    if (t.executorKind === 'review') throw new TeamError(`это ревью чужого PR #${t.reviewPr}: своей работы у задачи нет, сливать нечего`);
    const direct = !t.executorRef && !!t.prUrl;   // a pull request the developer opened without the executor
    if (!t.executorRef && !direct) throw new TeamError('у задачи нет ни работы исполнителя, ни открытого PR: сливать нечего');
    if (t.merged) throw new TeamError('задача уже слита');
    if (team.prClosed(t)) throw new TeamError('PR закрыт без слияния, сливать нечего');
    if (by.kind === 'agent') {
      if (p.mergeBy !== 'techlead') throw new TeamError('владелец не делегировал слияние: сливает он сам');
      // delegated merging does not answer a question put to the owner about this very task; his own word to merge it does
      const asked = word ? undefined : team.ownerAsked(t);
      if (asked) throw new TeamError(`по этой задаче владельцу задан вопрос ${asked.id} («${asked.title}»): без его ответа её не сливают. Не снимай вопрос, чтобы слить: дождись ответа, тебя разбудят.`);
      if (word) { if (t.status !== 'done' && t.status !== 'verify') throw new TeamError(`задача в статусе ${t.status}: сливать можно задачи на приёмке или принятые`); }
      else if (!team.landable(t)) throw new TeamError(`задача в статусе ${t.status}: сливать можно только принятые тестировщиками задачи (done)${team.integrationBranches(p.id).length ? ` или сданные (verify), если они идут в интеграционную ветку: ${team.integrationBranches(p.id).join(', ')}` : ''}${p.reviewedBranches ? `; в ветки ${p.reviewedBranches} — сданные (verify) после одобрения ревьюера` : ''}`);
      // not accepted yet: what counts is where the pull request really goes, not what the task says
      if (t.status === 'verify' && t.prUrl && !word) {
        const to = await this.prBase(t.prUrl, p.ghUser);
        if (to && team.reviewedBranch(t, to)) {
          // merged before the testers, so only with the reviewer's approval of this very pull request
          if (!(await this.prApproved(t.prUrl, p.ghUser))) throw new TeamError(`в ${to} сливают после одобрения ревьюера, а у PR его нет: дождись одобрения`);
        } else if (!to || !team.integrationBranch(p.id, t.repo, to)) throw new TeamError(`PR идёт в ветку «${to ?? 'не удалось узнать'}», а она не интеграционная: сначала задачу должны принять`);
      }
    } else if (t.status !== 'done' && t.status !== 'verify') throw new TeamError(`задача в статусе ${t.status}: сливать можно задачи на приёмке или принятые`);
    const base = t.baseTaskId ? team.db.get<Task>('tasks', t.baseTaskId) : undefined;
    if (base && !base.merged && base.status !== 'obsolete' && base.status !== 'cancelled') throw new TeamError(`сначала слей задачу «${base.title}» (${base.id}): эта начата от её ветки`);
    const busy = team.db.all<Task>('tasks', "base_task_id = ? AND status = 'in_progress'", t.id);
    if (busy.length) throw new TeamError(`на ветке этой задачи ещё работает исполнитель: ${busy.map((b) => `«${b.title}»`).join(', ')}. Слей её, когда они закончат: тебя разбудят.`);
    if (direct) await this.mergePr(t.prUrl!, method ?? p.mergeMethod, p.ghUser);
    else await this.forProject(p.id).land(t.executorRef!, method);
    team.db.update('tasks', t.id, { merged: true, executorStatus: 'merged', updatedAt: now() });
    // the owner's rule: work merged into the main branch is accepted on its own; an integration branch is accepted whole,
    // once, before it goes on, so a piece of it is done as soon as it is in there
    if (t.status === 'verify' && team.integrationBranch(p.id, t.repo, t.workBase)) team.setTaskStatus(t.id, 'done', by, 'слита в интеграционную ветку; приёмка — целиком по ветке');
    else if (t.status === 'verify' && word) team.setTaskStatus(t.id, 'done', by, `слита в ${team.targetBranch(t)} по решению владельца ${word.id}; тестировщики проверят её там`);
    else if (t.status === 'verify' && team.reviewedBranch(t)) team.setTaskStatus(t.id, 'done', by, `слита в ${team.targetBranch(t)} после одобрения ревьюера; тестировщики проверят её там`);
    team.emit({ type: 'task.merged', projectId: p.id, actor: by, taskId: t.id, summary: `«${t.title}» слита (${team.actorName(by)})`, payload: { ref: t.executorRef, branch: t.branch } });
    team.releaseDependents(t.id);   // what waited for this work to reach the main branch can start now
    // the work is in the project branch: the PM plans what follows (a build, the testers' package, the tracker)
    const pm = team.pm(p.id); if (pm) team.wake(pm.id, 'task_merged', { taskId: t.id }, `merged:${t.id}`);
    return team.task(t.id);
  }

  /** The owner's own resolved decision about this task, which lets it be merged before the testers accept it. */
  private ownerWordToLand(t: Task, decisionId: string): Decision {
    const d = this.team.db.get<Decision>('decisions', decisionId);
    if (!d || d.projectId !== t.projectId) throw new TeamError(`решение ${decisionId} не найдено в этом проекте`);
    if (d.taskId !== t.id) throw new TeamError(`решение ${d.id} принято не по этой задаче: слить по нему можно только ${d.taskId ?? 'задачу, к которой оно привязано'}`);
    if (d.status !== 'resolved' || d.resolvedBy !== 'owner' || d.bySubstitute) throw new TeamError(`решение ${d.id} не принято владельцем: без его слова задачу до приёмки не сливают`);
    return d;
  }

  /** The tech lead's answer to a checkpoint is itself a decision candidate and goes through the decision cycle. */
  proposeAnswer(checkpointId: string, agentId: string, a: AnswerProposal): Decision {
    const { team } = this; const cp = this.checkpoint(checkpointId);
    if (cp.status !== 'open') throw new TeamError(`чекпоинт уже ${cp.status}`);
    const t = team.task(cp.taskId);
    // a review of somebody else's pull request has no work to send back: the executor would refuse it anyway
    const review = t.executorKind === 'review';
    if (review && NO_REVIEW_FIX.includes(a.decision)) throw new TeamError(REVIEW_NO_FIX);
    if (!cp.allowed.includes(a.decision)) throw new TeamError(`decision должен быть одним из: ${cp.allowed.join(', ')}`);
    const response: CheckpointResponse = { decision: a.decision, comment: a.comment, answers: a.answers, edited: a.edited };
    // the details are stored before the decision is proposed: with autonomy propose() resolves it at once and answers
    // the executor from what is stored here, and an answer sent before this would go without its comment and answers
    team.db.update('checkpoints', cp.id, { response });
    const d = team.decisions.propose({
      projectId: cp.projectId, taskId: cp.taskId, agentId, title: `Чекпоинт исполнителя (${KIND_TITLES[cp.kind] ?? cp.kind}): «${t.title}»`,
      context: [cp.summary, a.comment ? `Комментарий к ответу: ${a.comment}` : '', a.answers ? `Ответы: ${JSON.stringify(a.answers)}` : ''].filter(Boolean).join('\n').slice(0, 4000),
      options: cp.allowed.filter((k) => !review || !NO_REVIEW_FIX.includes(k)).map((k) => ({ key: k, label: DECISION_LABELS[k] ?? k })), recommendation: a.decision, rationale: a.rationale,
      klass: a.klass, reversible: a.reversible, importance: a.importance, confidence: a.confidence, proposedPivotal: a.proposedPivotal, proposedDecider: a.proposedDecider,
      source: 'checkpoint', sourceRef: cp.id,
    });
    // propose() may already have resolved it (autonomy) and answered the executor
    if (this.checkpoint(cp.id).status === 'open') team.db.update('checkpoints', cp.id, { status: 'proposed', decisionId: d.id });
    else team.db.update('checkpoints', cp.id, { decisionId: d.id });
    return team.decisions.get(d.id);
  }

  async answerFromDecision(d: Decision): Promise<void> {
    const { team } = this;
    const cp = d.sourceRef ? team.db.get<Checkpoint>('checkpoints', d.sourceRef) : undefined;
    if (!cp || cp.status === 'answered' || cp.status === 'gone' || !d.chosen) return;
    const draft = (cp.response ?? {}) as CheckpointResponse;
    // the prepared details belong to the recommended answer only; another choice goes with the decider's comment
    const asRecommended = d.chosen === d.recommendation;
    const response: CheckpointResponse = asRecommended
      ? { ...draft, decision: d.chosen, comment: [draft.comment, d.chosenComment && d.resolvedBy !== `agent:${d.agentId}` ? d.chosenComment : ''].filter(Boolean).join('\n\n') || undefined }
      : { decision: d.chosen, comment: d.chosenComment ?? undefined };
    team.db.update('checkpoints', cp.id, { status: 'answered' });
    try { await this.forProject(cp.projectId).answer(cp.executorRef, response); }
    catch (e) { team.db.update('checkpoints', cp.id, { status: 'proposed', decisionId: d.id }); throw e; }
    team.db.update('checkpoints', cp.id, { response });
    team.emit({ type: 'checkpoint.answered', projectId: cp.projectId, actor: SYSTEM, taskId: cp.taskId, decisionId: d.id, summary: `Исполнителю отвечено: ${DECISION_LABELS[d.chosen] ?? d.chosen} («${cp.title}»)`, payload: { checkpointId: cp.id, response } });
  }

  startTicker(ms = 5000) { if (!this.timer) { this.timer = setInterval(() => { void this.sync().catch(() => {}); }, ms); this.timer.unref(); } }
  stopTicker() { if (this.timer) clearInterval(this.timer); this.timer = null; }
}
