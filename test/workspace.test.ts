import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CREDENTIAL_HELPER, Workspaces, denyList, onBitbucket } from '../src/workspace.js';
import { FakeExecutor, makeTeam } from './fakes.js';
import { createProject, ensureBasics } from '../src/seed.js';
import { Db } from '../src/db.js';
import { Team } from '../src/team.js';
import { Runtime, type RunSpec } from '../src/runtime.js';

let tmp: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } }).trim();

/** A remote with `main` and a long-running branch, and the local checkout of it the project points at. */
function repo(name = '') {
  const remote = path.join(tmp, `remote${name}.git`); const local = path.join(tmp, `local${name}`);
  fs.mkdirSync(remote); git(remote, 'init', '--bare', '-b', 'main');
  git(tmp, 'clone', remote, local);
  fs.writeFileSync(path.join(local, 'a.txt'), 'main\n'); git(local, 'add', '.'); git(local, 'commit', '-m', 'one'); git(local, 'push', 'origin', 'HEAD:main');
  git(local, 'switch', '-c', 'feature/mvp'); fs.writeFileSync(path.join(local, 'a.txt'), 'mvp\n'); git(local, 'commit', '-am', 'two'); git(local, 'push', 'origin', 'feature/mvp');
  git(local, 'switch', 'main');
  return { remote, local };
}

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-ws-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('working copies', () => {
  it('gives an agent a copy of every repository of the project, and moves the one it already had', async () => {
    const one = repo(); const two = repo('-two');
    const c = makeTeam();
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: one.local, executor: 'fake', baseBranch: 'feature/mvp', start: false });
    const ws = new Workspaces(path.join(tmp, 'home'));
    const dev = c.team.agents(project.id).find((a) => c.team.role(a.roleId).name === 'developer')!;
    const single = (await ws.prepare(project, dev, true, c.team.repos(project)))!;
    expect(single.copies).toEqual([{ name: 'local', path: single.path }]);
    fs.writeFileSync(path.join(single.path, 'wip.txt'), 'half done');

    expect(() => c.team.setRepos(project.id, [{ name: 'app', path: one.local }, { name: 'app', path: two.local }])).toThrow(/дважды/);
    expect(() => c.team.setRepos(project.id, [{ name: 'app', path: path.join(tmp, 'nowhere') }])).toThrow(/нет репозитория/);
    const now = c.team.setRepos(project.id, [{ name: 'app', path: one.local, baseBranch: 'feature/mvp' }, { name: 'tool', path: two.local }]);
    expect(now).toMatchObject({ repoPath: one.local, baseBranch: 'feature/mvp' });
    const w = (await ws.prepare(now, dev, true, c.team.repos(now)))!;
    expect(w.copies.map((x) => x.name)).toEqual(['app', 'tool']);
    expect(w.copies.every((x) => path.dirname(x.path) === w.path)).toBe(true);
    expect(fs.readFileSync(path.join(w.path, 'app', 'wip.txt'), 'utf8')).toBe('half done');   // unfinished work came along
    expect(fs.existsSync(single.path)).toBe(false);
    expect(fs.readFileSync(path.join(w.path, 'app', 'a.txt'), 'utf8')).toBe('mvp\n');
    expect(fs.readFileSync(path.join(w.path, 'tool', 'a.txt'), 'utf8')).toBe('main\n');
    expect(git(path.join(w.path, 'tool'), 'remote', 'get-url', 'origin')).toBe(two.remote);
    expect(w.deny).toContain('Bash(git push origin feature/mvp)');
    expect((await ws.prepare(now, dev, true, c.team.repos(now)))!.path).toBe(w.path);

    // the prompt names the repositories, and code work has to say which one it is for
    const text = c.runtime.systemPrompt(dev, c.team.role(dev.roleId), now);
    expect(c.team.repoFor(now, 'tool').path).toBe(two.local);
    expect(() => c.team.repoFor(now)).toThrow(/несколько репозиториев.*app, tool/);
    expect(() => c.team.repoFor(now, 'other')).toThrow(/нет репозитория «other»/);
    expect(text).not.toContain('`tool/`');   // this runtime has no working copies: the list is for those that do

    // the executor gets the repository the developer named, on that repository's branch
    const t = c.team.createTask({ projectId: now.id, title: 'Починить инструмент' }, { kind: 'owner' });
    c.team.assignTask(t.id, dev.id, { kind: 'owner' }); c.team.recordIntake(t.id, dev.id, true, []);
    await expect(c.team.exec.start(t.id, dev.id, 'сделай')).rejects.toThrow(/несколько репозиториев/);
    const started = await c.team.exec.start(t.id, dev.id, 'сделай', null, 'tool');
    expect(started.repo).toBe('tool');
    expect(c.executor.repoPaths).toEqual([two.local]);
    expect([...c.executor.tasks.values()][0]!.baseBranch).toBeNull();
  });

  it('gives each agent its own copy on the project branch and keeps unfinished work between turns', async () => {
    const { local, remote } = repo();
    const c = makeTeam();
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: local, executor: 'fake', baseBranch: 'feature/mvp', ghUser: 'someone', start: false });
    const ws = new Workspaces(path.join(tmp, 'home'), { token: async (user) => `token-of-${user}` });
    const [dev, other] = c.team.agents(project.id).filter((a) => c.team.role(a.roleId).name === 'developer');
    const pm = c.team.pm(project.id)!;

    const w = (await ws.prepare(project, dev!, true, c.team.repos(project)))!;
    expect(fs.readFileSync(path.join(w.path, 'a.txt'), 'utf8')).toBe('mvp\n');   // the project branch, not what the local checkout is on
    expect(w.write).toBe(true);
    expect(w.env).toEqual({ GH_TOKEN: 'token-of-someone' });
    // a login the owner gave the project's agents goes into their shells by name; keys he did not give stay out
    const given = new Workspaces(path.join(tmp, 'home'), { token: async (user) => `token-of-${user}`, secret: (n) => ({ ADMIN_USER: 'u', ADMIN_PASSWORD: 'p', OTHER: 'x' } as Record<string, string>)[n] });
    expect((await given.prepare({ ...project, shellKeys: 'ADMIN_USER, ADMIN_PASSWORD, MISSING' }, dev!, true, c.team.repos(project)))!.env).toEqual({ ADMIN_USER: 'u', ADMIN_PASSWORD: 'p', GH_TOKEN: 'token-of-someone' });
    expect(w.deny).toContain('Bash(git push origin feature/mvp)');
    const reader = (await ws.prepare(project, pm, false, c.team.repos(project)))!;
    expect(reader.write).toBe(false);
    expect(reader.path).not.toBe(w.path);
    expect((await ws.prepare(project, other!, true, c.team.repos(project)))!.path).not.toBe(w.path);

    // the copy pushes to the real remote, and the token is not stored anywhere in it
    expect(git(w.path, 'remote', 'get-url', 'origin')).toBe(remote);
    expect(fs.readFileSync(path.join(tmp, 'home', 'repos', project.id, '.git', 'config'), 'utf8')).not.toContain('token-of-someone');

    // unfinished work stays; new commits on the remote arrive with the next turn's fetch
    git(w.path, 'switch', '-c', 'APP-1_fix'); fs.writeFileSync(path.join(w.path, 'wip.txt'), 'half done');
    fs.writeFileSync(path.join(local, 'b.txt'), 'new\n'); git(local, 'switch', 'feature/mvp'); git(local, 'add', '.'); git(local, 'commit', '-m', 'three'); git(local, 'push', 'origin', 'feature/mvp');
    const again = (await ws.prepare(project, dev!, true, c.team.repos(project)))!;
    expect(again.path).toBe(w.path);
    expect(fs.readFileSync(path.join(w.path, 'wip.txt'), 'utf8')).toBe('half done');
    expect(git(w.path, 'log', '-1', '--format=%s', 'origin/feature/mvp')).toBe('three');
  });

  it('is handed to the turn of the agent with the code rules of its role, and a project without a repository gets none', async () => {
    const { local } = repo();
    // a team of its own: the helper's team already has a runtime that would take the turns
    const c = { team: new Team({ db: new Db(':memory:'), executors: { fake: new FakeExecutor() } }) };
    ensureBasics(c.team);
    const seen: { role: string; path?: string; write?: boolean; prompt: string; guard?: RunSpec['guard'] }[] = [];
    const runtime = new Runtime(c.team, { run: async (spec) => { seen.push({ role: spec.role.name, path: spec.workspace?.path, write: spec.workspace?.write, prompt: spec.systemPrompt, guard: spec.guard }); return { sessionId: 's', costUsd: 0, turns: 1, text: 'ок' }; } }, { workspaces: new Workspaces(path.join(tmp, 'home')), maxRunsPerHour: 1000 });
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: local, executor: 'fake', baseBranch: 'feature/mvp', start: false });
    const dev = c.team.agents(project.id).find((a) => c.team.role(a.roleId).name === 'developer')!; const pm = c.team.pm(project.id)!;
    c.team.wake(dev.id, 'owner_note', { text: 'почини' }); c.team.wake(pm.id, 'owner_note', { text: 'посмотри' });
    await runtime.settle();
    const d = seen.find((s) => s.role === 'developer')!; const p = seen.find((s) => s.role === 'pm')!;
    expect(d.path && p.path && d.path !== p.path).toBe(true);
    expect(d.write).toBe(true); expect(p.write).toBe(false);
    expect(d.prompt).toContain('task_submit'); expect(p.prompt).toContain('ничего не правишь');
    expect(d.prompt).toContain('у тебя своя рабочая копия');
    // the guard's shadow gets the turn's context: who, where, the protected branches with the project's base branch
    expect(d.guard).toMatchObject({ agentId: dev.id, role: 'developer', projectId: project.id, taskId: null, cwd: d.path, mode: 'current' });
    expect(d.guard!.protectedBranches).toEqual(['main', 'master', 'develop', 'feature/mvp']);
    // the service model of the second opinion is built (not called) with the db-backed cache
    expect(d.guard!.model?.model).toBe(process.env.AYA_SERVICE_MODEL || 'claude-haiku-5-5');
    expect(d.guard!.modelCache).toBeTruthy();

    const bare = createProject(c.team, { name: 'Без кода', goal: 'цель', executor: 'fake', start: false });
    c.team.wake(c.team.pm(bare.id)!.id, 'owner_note', { text: 'привет' });
    await runtime.settle();
    expect(seen[seen.length - 1]!.path).toBeUndefined();
    expect(seen[seen.length - 1]!.guard).toBeUndefined();
    expect(seen[seen.length - 1]!.prompt).not.toContain('# Код');
  });

  it('refuses the irreversible commands by name', () => {
    const d = denyList('feature/mvp');
    for (const x of ['Bash(sudo *)', 'Bash(git push --force*)', 'Bash(gh pr merge*)', 'Bash(git push origin develop)', 'Bash(git push origin main *)', 'Bash(git push * HEAD:feature/mvp*)']) expect(d).toContain(x);
  });
});

describe('a repository that cannot be fetched', () => {
  it('leaves the agent its copies of the other repositories and says which one is missing', async () => {
    const one = repo(); const two = repo('-two');
    const c = makeTeam();
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: one.local, executor: 'fake', start: false });
    const now = c.team.setRepos(project.id, [{ name: 'app', path: one.local }, { name: 'api', path: two.local }]);
    git(two.local, 'remote', 'set-url', 'origin', path.join(tmp, 'gone.git'));   // no access to its remote
    const ws = new Workspaces(path.join(tmp, 'home'));
    const dev = c.team.agents(project.id).find((a) => c.team.role(a.roleId).name === 'developer')!;
    const w = (await ws.prepare(now, dev, true, c.team.repos(now)))!;
    expect(w.copies.map((x) => x.name)).toEqual(['app']);
    expect(w.failed?.map((f) => f.name)).toEqual(['api']);
    expect(fs.readFileSync(path.join(w.path, 'app', 'a.txt'), 'utf8')).toBe('main\n');
  });
});

describe('Bitbucket', () => {
  const fill = (host: string, env: Record<string, string>) => execFileSync('git', ['-c', 'credential.helper=', '-c', `credential.helper=${CREDENTIAL_HELPER}`, 'credential', 'fill'], { input: `protocol=https\nhost=${host}\n\n`, encoding: 'utf8', env: { PATH: process.env.PATH!, GIT_TERMINAL_PROMPT: '0', ...env } });

  it('answers git with the Bitbucket token for bitbucket.org and with the GitHub token elsewhere', () => {
    const env = { GH_TOKEN: 'gh-secret', BITBUCKET_API_TOKEN: 'bb-secret' };
    expect(fill('bitbucket.org', env)).toContain('username=x-bitbucket-api-token-auth\npassword=bb-secret');
    expect(fill('github.com', env)).toContain('username=x-access-token\npassword=gh-secret');
  });

  it('recognises a repository on Bitbucket by its origin', () => {
    expect(onBitbucket('https://bitbucket.org/acme/api.git')).toBe(true);
    expect(onBitbucket('git@bitbucket.org:acme/api.git')).toBe(true);
    expect(onBitbucket('https://github.com/acme/api.git')).toBe(false);
    expect(onBitbucket('https://bitbucket.org.evil.test/acme/api.git')).toBe(false);
  });

  it('gives the Bitbucket keys only to a project with a repository there', async () => {
    const { local } = repo();
    const c = makeTeam();
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: local, executor: 'fake', start: false });
    const keys: Record<string, string> = { BITBUCKET_EMAIL: 'me@example.test', BITBUCKET_API_TOKEN: 'bb-secret' };
    const ws = new Workspaces(path.join(tmp, 'home'), { secret: (n) => keys[n] });
    const dev = c.team.agents(project.id).find((a) => c.team.role(a.roleId).name === 'developer')!;
    expect((await ws.prepare(project, dev, true, c.team.repos(project)))!.env).toEqual({});
  });
});
