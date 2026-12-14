import { beforeEach, describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { callTool, toolsFor } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import type { Agent, Project, Task } from '../src/types.js';

type Ctx = ReturnType<typeof makeTeam>;
let c: Ctx; let project: Project;

const dev = () => c.team.agentByAlias(project.id, 'Даша');
const tool = async (who: Agent, name: string, args: Record<string, unknown>) => {
  const role = c.team.db.get<{ name: string }>('roles', who.roleId)!.name;
  const t = toolsFor(role, []).find((x) => x.name === name)!;
  const r = await callTool(t, { team: c.team, agent: who }, args);
  let out: any = r.text; try { out = JSON.parse(r.text); } catch { /* plain text */ }
  return { isError: r.isError, out, text: r.text };
};
const wakes = (agentId: string, reason: string) => c.team.db.all<{ payload: any }>('wakeups', 'agent_id = ? AND reason = ?', agentId, reason);

const startReview = async (): Promise<Task> => {
  const t = c.team.createTask({ projectId: project.id, title: 'Ревью PR #42 в acme/widgets', description: 'Посмотреть чужой PR' }, { kind: 'owner' });
  c.team.assignTask(t.id, dev().id, { kind: 'owner' });
  const r = await tool(dev(), 'executor_review', { task_id: t.id, pr_number: 42 });
  expect(r.isError, r.text).toBe(false);
  return c.team.task(t.id);
};

beforeEach(() => {
  c = makeTeam(); c.runner.scripts = {};
  project = createProject(c.team, { name: 'Виджеты', goal: 'Ревью чужих PR', repoPath: process.cwd(), executor: 'fake', start: false });
  c.db.update('projects', project.id, { mergeBy: 'techlead' });
});

describe('executor_review edge cases', () => {
  it('a review whose PR is merged on GitHub while its result waits at the checkpoint does not stay in progress forever', async () => {
    const t = await startReview();
    c.executor.reviewed(t.executorRef!); await c.team.exec.sync();
    expect(c.team.task(t.id).status).toBe('in_progress');
    // sdlc 064a478 finishFromTerminalPr(MERGED): open HILs are cancelled, the run is marked succeeded, the task becomes `merged`
    const run = c.executor.tasks.get(t.executorRef!)!;
    run.pending = []; run.runStatus = 'succeeded'; run.status = 'merged';
    const read = c.executor.state.bind(c.executor);
    c.executor.state = async (ref) => { const s = await read(ref); return s.status === 'merged' ? { ...s, terminal: true, ok: true } : s; };
    await c.team.exec.sync();
    await c.team.exec.sync();
    const now = c.team.task(t.id);
    expect(now.executorStatus).toBe('merged');
    // sdlc does not close a merged task, and it is not asked to
    expect(c.executor.closed).toEqual([]);
    expect(wakes(dev().id, 'executor_finished')[0]!.payload).toMatchObject({ review: true, prNumber: 42, prMerged: true });
    // expected: the review ends one way or another (done or blocked) and the assignee hears about it
    expect(now.status).not.toBe('in_progress');
    expect(wakes(dev().id, 'executor_finished').length + wakes(dev().id, 'executor_failed').length).toBeGreaterThan(0);
  });

  it('a review whose PR is closed on GitHub keeps today\'s failure handling: blocked and the assignee woken', async () => {
    const t = await startReview();
    c.executor.reviewed(t.executorRef!); await c.team.exec.sync();
    const run = c.executor.tasks.get(t.executorRef!)!;
    run.pending = []; run.runStatus = 'aborted'; run.status = 'closed';
    const read = c.executor.state.bind(c.executor);
    c.executor.state = async (ref) => { const s = await read(ref); return s.status === 'closed' ? { ...s, terminal: true, ok: false } : s; };
    await c.team.exec.sync();
    expect(c.team.task(t.id).status).toBe('blocked');
    expect(wakes(dev().id, 'executor_failed')).toHaveLength(1);
    expect(c.team.task(t.id).prUrl).toBeNull();
  });

  it('does not finish at succeeded while the run has not succeeded, and finishes at succeeded with a succeeded run', async () => {
    const t = await startReview();
    const run = c.executor.tasks.get(t.executorRef!)!;
    run.status = 'succeeded'; run.runStatus = 'running'; run.outcome = c.executor.reviewOutcome;
    await c.team.exec.sync();
    expect(c.team.task(t.id).status).toBe('in_progress');
    run.runStatus = 'succeeded';
    await c.team.exec.sync();
    expect(c.team.task(t.id)).toMatchObject({ status: 'done', reviewOutcome: c.executor.reviewOutcome, prUrl: null, branch: null });
    expect(c.executor.closed).toEqual([{ ref: t.executorRef, opts: { closePr: false, deleteBranch: false } }]);
  });

  it('executor_status shows the PR number before the review is finished, with no outcome yet', async () => {
    const t = await startReview();
    const st = await tool(dev(), 'executor_status', { task_id: t.id });
    expect(st.out.review).toMatchObject({ pr_number: 42, finished: false, verdict: null, findings: [] });
  });

  it('rejects a non-positive or fractional pr_number at the schema', async () => {
    const t = c.team.createTask({ projectId: project.id, title: 'Ревью', description: '' }, { kind: 'owner' });
    c.team.assignTask(t.id, dev().id, { kind: 'owner' });
    for (const pr of [0, -1, 4.2]) expect((await tool(dev(), 'executor_review', { task_id: t.id, pr_number: pr })).isError).toBe(true);
    expect(c.executor.tasks.size).toBe(0);
  });
});
