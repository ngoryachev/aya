import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, ROLE_TOOLS, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { Db, SCHEMA_STEPS } from '../src/db.js';
import type { Agent, Checkpoint, Project, Task } from '../src/types.js';

type Ctx = ReturnType<typeof makeTeam>;
let c: Ctx; let project: Project;
const PR = 'https://github.com/acme/widgets/pull/42';
const selfAssessment = { klass: 'process', reversible: true, importance: 'low', confidence: 0.9, proposed_pivotal: false, proposed_decider: { kind: 'self' } };

const dev = () => c.team.agentByAlias(project.id, 'Даша');
const lead = () => c.team.lead(project.id)!;
/** Calls a tool the way the agent sees it; the result as an object when it is one. */
const tool = async (who: Agent, name: string, args: Record<string, unknown>) => {
  const role = c.team.db.get<{ name: string }>('roles', who.roleId)!.name;
  const t = toolsFor(role, []).find((x) => x.name === name);
  if (!t) throw new Error(`${role} has no tool ${name}`);
  const r = await callTool(t, { team: c.team, agent: who }, args);
  let out: any = r.text; try { out = JSON.parse(r.text); } catch { /* plain text */ }
  return { isError: r.isError, out, text: r.text };
};
const wakes = (agentId: string, reason: string) => c.team.db.all<{ payload: any }>('wakeups', 'agent_id = ? AND reason = ?', agentId, reason);
const events = (type: string) => c.team.db.all<{ summary: string; taskId: string | null }>('events', 'type = ?', type);

/** A task assigned to the developer, open and ready. */
const reviewTask = () => {
  const t = c.team.createTask({ projectId: project.id, title: 'Ревью PR #42 в acme/widgets', description: 'Посмотреть чужой PR' }, { kind: 'owner' });
  c.team.assignTask(t.id, dev().id, { kind: 'owner' });
  return c.team.task(t.id);
};
const startReview = async (t: Task, args: Record<string, unknown> = {}) => {
  const r = await tool(dev(), 'executor_review', { task_id: t.id, pr_number: 42, ...args });
  expect(r.isError, r.text).toBe(false);
  return c.team.task(t.id);
};

beforeEach(() => {
  c = makeTeam(); c.runner.scripts = {};
  project = createProject(c.team, { name: 'Виджеты', goal: 'Ревью чужих PR', repoPath: process.cwd(), executor: 'fake', start: false });
  c.db.update('projects', project.id, { mergeBy: 'techlead' });
});

describe('executor_review', () => {
  it('is given to the developer and the tech lead, next to an unchanged executor_start', () => {
    expect(ROLE_TOOLS.developer).toContain('executor_review');
    expect(ROLE_TOOLS.techlead).toContain('executor_review');
    expect(ROLE_TOOLS.developer).toContain('executor_start');
    expect(ROLE_TOOLS.techlead).not.toContain('executor_start');
  });

  it('starts a line-level review with nothing published by default and marks the task as a review', async () => {
    const t = await startReview(reviewTask());
    const run = c.executor.tasks.get(t.executorRef!)!;
    expect(run.review).toEqual({ prNumber: 42, reviewMode: 'line', publish: false });
    expect(t).toMatchObject({ status: 'in_progress', executorKind: 'review', reviewPr: 42, reviewOutcome: null, prUrl: null, branch: null, executorStatus: 'created' });
    expect(events('executor.started').at(-1)!.summary).toContain('PR #42');
  });

  it('passes the mode and publishing on when asked to, and lets the tech lead start it', async () => {
    const t = reviewTask();
    const r = await tool(lead(), 'executor_review', { task_id: t.id, pr_number: 42, review_mode: 'line', publish: true });
    expect(r.isError, r.text).toBe(false);
    expect(c.executor.tasks.get(c.team.task(t.id).executorRef!)!.review).toEqual({ prNumber: 42, reviewMode: 'line', publish: true });
    // another developer may not
    const other = reviewTask();
    expect((await tool(c.team.agentByAlias(project.id, 'Дима'), 'executor_review', { task_id: other.id, pr_number: 43 })).isError).toBe(true);
  });

  it('never takes the pull request and branch under review as the task\'s own: nothing to land', async () => {
    const t = await startReview(reviewTask());
    c.executor.reviewed(t.executorRef!);   // pr_open, the author's prUrl and branch, the result waits at approve_result
    await c.team.exec.sync();
    const now = c.team.task(t.id);
    expect(now.executorStatus).toBe('pr_open');
    expect(now.prUrl).toBeNull(); expect(now.branch).toBeNull();
    expect(c.team.landable(now)).toBe(false);
    expect(wakes(lead().id, 'tasks_to_land')).toHaveLength(0);
    // even when it is done and the run is still known, nothing of it is to be merged, by anybody
    c.db.update('tasks', t.id, { status: 'done' });
    expect(c.team.landable(c.team.task(t.id))).toBe(false);
    const land = await tool(lead(), 'task_land', { task_id: t.id });
    expect(land.isError).toBe(true); expect(land.text).toContain('PR #42');
    await expect(c.team.exec.land(t.id, { kind: 'owner' })).rejects.toThrow(/сливать нечего/);
    expect(c.executor.landed).toEqual([]);
  });

  it('is not finished while the review runs or its result waits at the checkpoint', async () => {
    const t = await startReview(reviewTask());
    await c.team.exec.sync();   // running
    expect(c.team.task(t.id).status).toBe('in_progress');
    c.executor.reviewed(t.executorRef!);
    await c.team.exec.sync();   // pr_open, approve_result open
    expect(c.team.task(t.id).status).toBe('in_progress');
    expect(c.team.db.all<Checkpoint>('checkpoints', 'task_id = ?', t.id).map((x) => x.kind)).toEqual(['approve_result']);
    // pr_open with nothing asked, but the run still goes on: not finished either
    const run = c.executor.tasks.get(t.executorRef!)!; run.pending = []; run.runStatus = 'running';
    await c.team.exec.sync();
    expect(c.team.task(t.id).status).toBe('in_progress');
    expect(c.executor.closed).toEqual([]);
    expect(wakes(dev().id, 'executor_finished')).toHaveLength(0);
  });

  it('when finished keeps what it found, closes the executor\'s task leaving the PR alone, is done and wakes the assignee', async () => {
    const t = await startReview(reviewTask());
    c.executor.reviewed(t.executorRef!); await c.team.exec.sync();
    await c.executor.answer(`${t.executorRef}-r`, { decision: 'approve' });   // answered: the run stops after the result
    await c.team.exec.sync();
    const done = c.team.task(t.id);
    expect(c.executor.closed).toEqual([{ ref: t.executorRef, opts: { closePr: false, deleteBranch: false } }]);
    expect(done.status).toBe('done');
    expect(done.reviewOutcome).toEqual(c.executor.reviewOutcome);
    expect(done.prUrl).toBeNull();
    expect(c.team.db.all<{ summary: string }>('events', "type = 'task.status' AND task_id = ?", t.id).at(-1)!.summary).toContain('review finished');
    const woke = wakes(dev().id, 'executor_finished');
    expect(woke).toHaveLength(1); expect(woke[0]!.payload).toMatchObject({ taskId: t.id, review: true, prNumber: 42 });
    expect(c.runtime.wakePrompt(c.team.db.all<any>('wakeups', "reason = 'executor_finished'")[0]!)).toContain('ревью PR #42');
    expect(wakes(lead().id, 'tasks_to_land')).toHaveLength(0);
    // the result is there after the executor's task is closed
    const st = await tool(dev(), 'executor_status', { task_id: t.id });
    expect(st.out.review).toEqual({ pr_number: 42, finished: true, verdict: 'request_changes', summary: 'Нужна проверка границ', findings: c.executor.reviewOutcome.findings });
    // and it is not followed any more
    const read = c.executor.state.bind(c.executor); let reads = 0;
    c.executor.state = async (ref) => { reads++; return read(ref); };
    await c.team.exec.sync();
    expect(reads).toBe(0);
    expect(c.executor.closed).toHaveLength(1);
  });

  it('is done even when the executor\'s task cannot be closed, and says so in the feed', async () => {
    const t = await startReview(reviewTask());
    c.executor.closeFails = 'sdlc POST /tasks/x1/close: boom';
    c.executor.reviewed(t.executorRef!); await c.team.exec.sync();
    await c.executor.answer(`${t.executorRef}-r`, { decision: 'approve' });
    await c.team.exec.sync();
    expect(c.team.task(t.id).status).toBe('done');
    expect(c.executor.closed).toHaveLength(1);
    const err = events('executor.error').filter((e) => e.taskId === t.id);
    expect(err).toHaveLength(1); expect(err[0]!.summary).toContain('boom');
    expect(wakes(dev().id, 'executor_finished')).toHaveLength(1);
  });

  it('refuses fix and request_changes at its checkpoint before anything reaches the executor', async () => {
    const t = await startReview(reviewTask());
    c.executor.reviewed(t.executorRef!); await c.team.exec.sync();
    const cp = c.team.db.one<Checkpoint>('checkpoints', 'task_id = ?', t.id)!;
    for (const decision of ['fix', 'request_changes']) {
      const r = await tool(lead(), 'checkpoint_answer', { checkpoint_id: cp.id, decision, comment: 'Поправь', rationale: 'так', ...selfAssessment });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('у ревью чужого PR нет реализации, fix не поддерживается');
    }
    expect(c.executor.tasks.get(t.executorRef!)!.answers).toEqual([]);
    expect(c.team.exec.checkpoint(cp.id).status).toBe('open');
    // nor can the review be sent back for rework
    const rework = await tool(dev(), 'executor_rework', { task_id: t.id, text: 'Поправь границы' });
    expect(rework.isError).toBe(true); expect(rework.text).toContain('у ревью чужого PR нет реализации, fix не поддерживается');
    expect(c.executor.tasks.get(t.executorRef!)!.reworks).toEqual([]);
    // approve goes through, and its decision does not offer sending the work back
    const ok = await tool(lead(), 'checkpoint_answer', { checkpoint_id: cp.id, decision: 'approve', rationale: 'Замечания записаны', ...selfAssessment });
    expect(ok.isError, ok.text).toBe(false);
    expect(c.team.decisions.get(c.team.exec.checkpoint(cp.id).decisionId!).options.map((o) => o.key)).toEqual(['approve', 'abort']);
  });

  it('gives the agent the executor\'s refusal of a second review of the same PR, and closes nothing', async () => {
    const t = reviewTask();
    c.executor.refuseNextStart = { status: 409, error: 'an open task already reviews pull request #42' };
    const r = await tool(dev(), 'executor_review', { task_id: t.id, pr_number: 42 });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('#42'); expect(r.text).toContain('an open task already reviews pull request #42');
    expect(c.executor.closed).toEqual([]); expect(c.executor.aborted).toEqual([]);
    expect(c.team.task(t.id)).toMatchObject({ status: 'open', executorRef: null, executorKind: null, reviewPr: null });
  });

  it('starts again after a failed or aborted run; a live one only with restart', async () => {
    const t = await startReview(reviewTask());
    const first = t.executorRef!;
    // live: refused without restart
    const again = await tool(dev(), 'executor_review', { task_id: t.id, pr_number: 42 });
    expect(again.isError).toBe(true); expect(again.text).toContain('уже у исполнителя');
    // with restart: the old run is aborted, its open checkpoint is gone, a new run starts
    c.executor.reviewed(first); await c.team.exec.sync();
    const cp = c.team.db.one<Checkpoint>('checkpoints', 'task_id = ?', t.id)!;
    const restarted = await startReview(c.team.task(t.id), { restart: true });
    expect(c.executor.aborted).toEqual([first]);
    expect(c.team.exec.checkpoint(cp.id).status).toBe('gone');
    expect(restarted.executorRef).not.toBe(first);
    // the new run is aborted at the executor: the task is blocked, and calling the tool again starts the review anew
    await c.executor.abort(restarted.executorRef!);
    await c.team.exec.sync();
    expect(c.team.task(t.id).status).toBe('blocked');
    expect(wakes(dev().id, 'executor_failed')).toHaveLength(1);
    const third = await startReview(c.team.task(t.id));
    expect(third.status).toBe('in_progress');
    expect(c.executor.tasks.size).toBe(3);
    expect(c.executor.closed).toEqual([]);
  });

  it('can be stopped while its result waits at the checkpoint: its open pull request does not make it finished', async () => {
    const t = await startReview(reviewTask());
    c.executor.reviewed(t.executorRef!); await c.team.exec.sync();
    expect(c.team.task(t.id).executorStatus).toBe('pr_open');
    const r = await tool(dev(), 'executor_stop', { task_id: t.id, why: 'PR закрыли без нас' });
    expect(r.isError, r.text).toBe(false);
    expect(c.executor.aborted).toEqual([t.executorRef]);
    expect(c.executor.closed).toEqual([]);
  });

  it('leaves the ordinary start alone: an implementation run on a task that was a review is ordinary work', async () => {
    const t = await startReview(reviewTask());
    await c.executor.abort(t.executorRef!); await c.team.exec.sync();
    c.db.update('tasks', t.id, { intake: { ready: true, gaps: [], at: new Date().toISOString() } });
    const r = await tool(dev(), 'executor_start', { task_id: t.id, prompt: 'Сделай задачу' });
    expect(r.isError, r.text).toBe(false);
    const now = c.team.task(t.id);
    expect(now).toMatchObject({ executorKind: null, reviewPr: null });
    expect(c.executor.tasks.get(now.executorRef!)!.review).toBeUndefined();
  });
});

describe('the review columns of tasks', () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

  it('are added to an existing database, empty for the tasks already there', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-review-')); dirs.push(dir);
    const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const before = SCHEMA_STEPS.length - 1;
    SCHEMA_STEPS.slice(0, before).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    const at = new Date().toISOString();
    raw.prepare("INSERT INTO tasks (id, project_id, title, created_by, executor_ref, executor_status, pr_url, created_at, updated_at) VALUES ('t_old', 'p1', 'Старая задача', 'owner', 'x9', 'pr_open', 'https://github.com/acme/widgets/pull/7', ?, ?)").run(at, at);
    raw.close();
    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: 1 });
    const cols = db.query<{ name: string; type: string }>('PRAGMA table_info(tasks)');
    expect(cols.filter((x) => ['executor_kind', 'review_pr', 'review_outcome'].includes(x.name)).map((x) => [x.name, x.type])).toEqual([['executor_kind', 'TEXT'], ['review_pr', 'INTEGER'], ['review_outcome', 'TEXT']]);
    expect(db.get<Task>('tasks', 't_old')).toMatchObject({ executorKind: null, reviewPr: null, reviewOutcome: null, prUrl: 'https://github.com/acme/widgets/pull/7' });
    // the outcome is kept as JSON and read back whole
    const outcome = { verdict: 'approve', summary: 'Годится', findings: [] };
    db.update('tasks', 't_old', { executorKind: 'review', reviewPr: 7, reviewOutcome: outcome });
    expect(db.get<Task>('tasks', 't_old')).toMatchObject({ executorKind: 'review', reviewPr: 7, reviewOutcome: outcome });
  });
});
