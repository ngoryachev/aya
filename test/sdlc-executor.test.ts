import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExecutorHttpError, SdlcExecutor } from '../src/executor.js';

/** A stand-in for the sdlc server: refuses a comment on the decisions it has nowhere to deliver one for. */
function server(refuse: (body: { decision: string; comment?: string }) => string | null) {
  const sent: { decision: string; comment?: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body); sent.push(body);
    const error = refuse(body);
    return { ok: !error, status: error ? 400 : 200, json: async () => (error ? { error } : {}) };
  });
  return sent;
}
afterEach(() => vi.unstubAllGlobals());

describe('answering the executor', () => {
  const sdlc = () => new SdlcExecutor('http://sdlc.test', 'token', null);

  it('sends the answer again without the comment when the executor has nowhere to deliver it', async () => {
    const sent = server((b) => (b.comment ? 'pr_feedback: a comment is not delivered with skip; answer approve to pass guidance' : null));
    await sdlc().answer('h1', { decision: 'skip', comment: 'Эти замечания уже рассмотрены.' });
    expect(sent).toEqual([{ decision: 'skip', comment: 'Эти замечания уже рассмотрены.' }, { decision: 'skip' }]);
  });

  it('keeps the comment where it is delivered, and does not hide other refusals', async () => {
    const ok = server(() => null);
    await sdlc().answer('h1', { decision: 'approve', comment: 'С поправкой.' });
    expect(ok).toEqual([{ decision: 'approve', comment: 'С поправкой.' }]);
    const other = server(() => 'request_changes needs a comment or at least one finding marked to fix');
    await expect(sdlc().answer('h1', { decision: 'request_changes', comment: 'x' })).rejects.toThrow(/needs a comment/);
    expect(other).toHaveLength(1);   // not retried
  });
});

/** A stand-in for the sdlc server that records every request and answers with what `reply` gives for it. */
function recorder(reply: (method: string, url: string) => { status?: number; json: unknown } = () => ({ json: { id: 't_1' } })) {
  const sent: { method: string; url: string; raw: string | undefined; body: any }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { method: string; body?: string }) => {
    sent.push({ method: init.method, url, raw: init.body, body: init.body === undefined ? undefined : JSON.parse(init.body) });
    const r = reply(init.method, url); const status = r.status ?? 200;
    return { ok: status < 400, status, json: async () => r.json };
  });
  return sent;
}

describe('a review of an existing pull request', () => {
  const sdlc = (model: string | null = null) => new SdlcExecutor('http://sdlc.test', 'token', model);

  it('starts the review-pr pipeline with nothing published by default: no statement, no base, stops at the result', async () => {
    const sent = recorder();
    const { ref } = await sdlc().start({ repoPath: '/repos/widgets', title: 'Ревью PR #42', review: { prNumber: 42, reviewMode: 'conceptual', publish: false } });
    expect(ref).toBe('t_1');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe('POST'); expect(sent[0]!.url).toBe('http://sdlc.test/api/tasks');
    expect(sent[0]!.body).toEqual({ repoPath: '/repos/widgets', title: 'Ревью PR #42', pipeline: 'review-pr', prNumber: 42, reviewMode: 'conceptual', postReview: false, approveOnClean: false, stopAfter: 'approve_result' });
    expect(sent[0]!.body).not.toHaveProperty('prompt'); expect(sent[0]!.body).not.toHaveProperty('baseBranch');
  });

  it('publishes the review and approves a clean one when asked to, and runs to the end', async () => {
    const sent = recorder();
    await sdlc('opus').start({ repoPath: '/repos/widgets', title: 'Ревью PR #42', review: { prNumber: 42, reviewMode: 'line', publish: true } });
    expect(sent[0]!.body).toEqual({ repoPath: '/repos/widgets', title: 'Ревью PR #42', pipeline: 'review-pr', prNumber: 42, reviewMode: 'line', postReview: true, approveOnClean: true, modelOverrides: { '*': { model: 'opus' } } });
    expect(sent[0]!.body).not.toHaveProperty('stopAfter');
  });

  it('fetches a base branch from origin into the clone before starting, and only such a base', async () => {
    const sent = recorder(); const fetched: string[] = [];
    const make = () => { const e = sdlc(); e.fetchBase = async (repo, branch) => { fetched.push(`${repo} ${branch} after ${sent.length}`); }; return e; };
    await make().start({ repoPath: '/repos/widgets', title: 'Задача', prompt: 'Сделай', baseBranch: 'feature/PTTG-V3', baseRemote: 'origin' });
    await make().start({ repoPath: '/repos/widgets', title: 'Задача', prompt: 'Сделай', baseBranch: 'aya/t_0' });
    await make().start({ repoPath: '/repos/widgets', title: 'Задача', prompt: 'Сделай' });
    expect(fetched).toEqual(['/repos/widgets feature/PTTG-V3 after 0']);
    expect(sent).toHaveLength(3);
  });

  it('leaves the request of ordinary work exactly as it was', async () => {
    const sent = recorder();
    await sdlc().start({ repoPath: '/repos/widgets', title: 'Задача', prompt: 'Сделай задачу' });
    await sdlc('opus').start({ repoPath: '/repos/widgets', title: 'Задача', prompt: 'Сделай задачу', pipeline: 'standard', baseBranch: 'develop', baseRemote: 'origin' });
    await sdlc().start({ repoPath: '/repos/widgets', title: 'Задача', prompt: 'Сделай задачу', baseBranch: 'aya/t_0' });
    expect(sent.map((s) => s.raw)).toEqual([
      '{"repoPath":"/repos/widgets","prompt":"Сделай задачу","title":"Задача"}',
      '{"repoPath":"/repos/widgets","prompt":"Сделай задачу","title":"Задача","pipeline":"standard","baseBranch":"develop","baseRemote":"origin","modelOverrides":{"*":{"model":"opus"}}}',
      '{"repoPath":"/repos/widgets","prompt":"Сделай задачу","title":"Задача","baseBranch":"aya/t_0","baseRemote":null}',
    ]);
  });

  it('reads the run status and what the last review phase found', async () => {
    const found = { verdict: 'approve', summary: 'Годится', findings: [] };
    recorder(() => ({ json: {
      task: { id: 't_1', status: 'pr_open', prUrl: 'https://github.com/acme/widgets/pull/42', branch: 'feature/x' },
      run: { status: 'succeeded' }, openHil: [],
      phaseRuns: [{ phaseName: 'review', structuredOutput: { verdict: 'request_changes', summary: 'старое', findings: [] } }, { phaseName: 'review', structuredOutput: found }, { phaseName: 'approve_result', structuredOutput: null }],
    } }));
    const st = await sdlc().state('t_1');
    expect(st).toMatchObject({ status: 'pr_open', ok: true, terminal: true, runStatus: 'succeeded', review: found });
  });

  it('has no review and no run status when sdlc gives none', async () => {
    recorder(() => ({ json: { task: { id: 't_1', status: 'running', prUrl: null, branch: null }, openHil: [] } }));
    expect(await sdlc().state('t_1')).toMatchObject({ runStatus: null, review: null });
  });

  it('closes the task without touching the pull request or its branch', async () => {
    const sent = recorder(() => ({ json: {} }));
    await sdlc().close('t_1', { closePr: false, deleteBranch: false });
    expect(sent).toEqual([{ method: 'POST', url: 'http://sdlc.test/api/tasks/t_1/close', raw: '{"closePr":false,"deleteBranch":false}', body: { closePr: false, deleteBranch: false } }]);
  });

  it('keeps the HTTP status and the words of a refusal', async () => {
    recorder(() => ({ status: 409, json: { error: 'an open task already reviews pull request #42' } }));
    const e = await sdlc().start({ repoPath: '/repos/widgets', title: 'Ревью', review: { prNumber: 42, reviewMode: 'conceptual', publish: false } }).catch((x) => x);
    expect(e).toBeInstanceOf(ExecutorHttpError);
    expect(e).toMatchObject({ status: 409, detail: 'an open task already reviews pull request #42', message: 'sdlc POST /tasks: an open task already reviews pull request #42' });
  });
});

describe('Bitbucket pull request links', () => {
  it('reads workspace, repository and number, and nothing from other links', async () => {
    const { bitbucketPr } = await import('../src/executor.js');
    expect(bitbucketPr('https://bitbucket.org/timteo/pttg/pull-requests/42')).toEqual({ workspace: 'timteo', repo: 'pttg', id: 42 });
    expect(bitbucketPr('https://bitbucket.org/timteo/pttg-admin/pull-requests/7/overview')).toEqual({ workspace: 'timteo', repo: 'pttg-admin', id: 7 });
    expect(bitbucketPr('https://github.com/acme/app/pull/42')).toBeNull();
    expect(bitbucketPr('https://bitbucket.org.evil.test/a/b/pull-requests/1')).toBeNull();
  });
});

describe('a reviewer\'s approval of a Bitbucket pull request', () => {
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.BITBUCKET_EMAIL; delete process.env.BITBUCKET_API_TOKEN; });
  it('counts only when it came after the last commits', async () => {
    const { makeTeam } = await import('./fakes.js');
    const c = makeTeam(); const url = 'https://bitbucket.org/timteo/pttg-admin/pull-requests/21';
    process.env.BITBUCKET_EMAIL = 'me@x.test'; process.env.BITBUCKET_API_TOKEN = 't';
    const pr = { created_on: '2026-12-17T10:00:00+00:00', source: { commit: { hash: 'e020da3abcde' } }, participants: [{ role: 'REVIEWER', approved: true, user: { uuid: '{dima}' } }] };
    let activity: unknown[] = []; let comments: unknown[] = [];
    vi.stubGlobal('fetch', async (u: string) => {
      const body = u.includes('/activity') ? { values: activity } : u.includes('/comments') ? { values: comments } : pr;
      return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
    });
    // approved at 10:38, the fixes came at 11:16: the approval is of the old code
    activity = [
      { update: { date: '2026-12-18T11:16:54+00:00', source: { commit: { hash: 'e020da3abcde' } } } },
      { approval: { date: '2026-12-18T10:38:00+00:00', user: { uuid: '{dima}' } } },
      { update: { date: '2026-12-17T10:00:00+00:00', source: { commit: { hash: '9e6eb2423c62' } } } },
    ];
    expect(await c.team.exec.prApproved(url, null)).toBe(false);
    // he looked again after the fixes
    activity = [{ approval: { date: '2026-12-18T12:00:00+00:00', user: { uuid: '{dima}' } } }, ...activity];
    expect(await c.team.exec.prApproved(url, null)).toBe(true);
    // an approval with no later commits at all counts from the opening of the pull request
    activity = [{ approval: { date: '2026-12-17T11:00:00+00:00', user: { uuid: '{dima}' } } }];
    expect(await c.team.exec.prApproved(url, null)).toBe(true);
    // remarks with the approval: it counts once each of them is answered or resolved
    comments = [{ id: 1, user: { uuid: '{dima}' } }, { id: 2, user: { uuid: '{dima}' } }, { id: 3, parent: { id: 1 }, user: { uuid: '{me}' } }];
    expect(await c.team.exec.prApproved(url, null)).toBe(false);
    comments.push({ id: 4, user: { uuid: '{dima}' }, resolution: { type: 'resolved' } }, { id: 5, parent: { id: 2 }, user: { uuid: '{dima}' } });
    expect(await c.team.exec.prApproved(url, null)).toBe(false);   // he only added to his own remark
    comments.push({ id: 6, parent: { id: 2 }, user: { uuid: '{me}' } }, { id: 7, user: { uuid: '{dima}' }, deleted: true });
    expect(await c.team.exec.prApproved(url, null)).toBe(true);
    pr.participants[0]!.approved = false;
    expect(await c.team.exec.prApproved(url, null)).toBe(false);
  });
});

describe('merging a Bitbucket pull request', () => {
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.BITBUCKET_EMAIL; delete process.env.BITBUCKET_API_TOKEN; });
  it('asks Bitbucket for a merge commit or a squash, refuses a rebase, and reports what Bitbucket says', async () => {
    const { makeTeam } = await import('./fakes.js');
    const c = makeTeam(); const url = 'https://bitbucket.org/timteo/pttg/pull-requests/47';
    await expect(c.team.exec.mergePr(url, 'merge', null)).rejects.toThrow(/нет ключа Bitbucket/);
    process.env.BITBUCKET_EMAIL = 'me@x.test'; process.env.BITBUCKET_API_TOKEN = 't';
    const calls: { url: string; method: string; body: unknown }[] = []; let answer = { status: 200, body: '{}' };
    vi.stubGlobal('fetch', async (u: string, init: { method: string; body?: string }) => {
      calls.push({ url: u, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return { ok: answer.status < 300, status: answer.status, text: async () => answer.body, json: async () => JSON.parse(answer.body) };
    });
    await c.team.exec.mergePr(url, 'merge', null);
    expect(calls[0]).toEqual({ url: 'https://api.bitbucket.org/2.0/repositories/timteo/pttg/pullrequests/47/merge', method: 'POST', body: { merge_strategy: 'merge_commit', close_source_branch: true } });
    await c.team.exec.mergePr(url, 'squash', null);
    expect((calls[1]!.body as { merge_strategy: string }).merge_strategy).toBe('squash');
    await expect(c.team.exec.mergePr(url, 'rebase', null)).rejects.toThrow(/rebase/);
    answer = { status: 400, body: JSON.stringify({ error: { message: "You can't merge until you resolve all merge conflicts." } }) };
    await expect(c.team.exec.mergePr(url, 'merge', null)).rejects.toThrow(/400 You can't merge/);
  });
});
