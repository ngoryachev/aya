import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Workspaces, denyList } from '../src/workspace.js';
import { FakeExecutor, makeTeam } from './fakes.js';
import { createProject, ensureBasics } from '../src/seed.js';
import { Db } from '../src/db.js';
import { Team } from '../src/team.js';
import { Runtime } from '../src/runtime.js';

let tmp: string;
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } }).trim();

/** A remote with `main` and a long-running branch, and the local checkout of it the project points at. */
function repo() {
  const remote = path.join(tmp, 'remote.git'); const local = path.join(tmp, 'local');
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
  it('gives each agent its own copy on the project branch and keeps unfinished work between turns', async () => {
    const { local, remote } = repo();
    const c = makeTeam();
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: local, executor: 'fake', baseBranch: 'feature/mvp', ghUser: 'someone', start: false });
    const ws = new Workspaces(path.join(tmp, 'home'), { token: async (user) => `token-of-${user}` });
    const [dev, other] = c.team.agents(project.id).filter((a) => c.team.role(a.roleId).name === 'developer');
    const pm = c.team.pm(project.id)!;

    const w = (await ws.prepare(project, dev!, true))!;
    expect(fs.readFileSync(path.join(w.path, 'a.txt'), 'utf8')).toBe('mvp\n');   // the project branch, not what the local checkout is on
    expect(w.write).toBe(true);
    expect(w.env).toEqual({ GH_TOKEN: 'token-of-someone' });
    expect(w.deny).toContain('Bash(git push origin feature/mvp)');
    const reader = (await ws.prepare(project, pm, false))!;
    expect(reader.write).toBe(false);
    expect(reader.path).not.toBe(w.path);
    expect((await ws.prepare(project, other!, true))!.path).not.toBe(w.path);

    // the copy pushes to the real remote, and the token is not stored anywhere in it
    expect(git(w.path, 'remote', 'get-url', 'origin')).toBe(remote);
    expect(fs.readFileSync(path.join(tmp, 'home', 'repos', project.id, '.git', 'config'), 'utf8')).not.toContain('token-of-someone');

    // unfinished work stays; new commits on the remote arrive with the next turn's fetch
    git(w.path, 'switch', '-c', 'APP-1_fix'); fs.writeFileSync(path.join(w.path, 'wip.txt'), 'half done');
    fs.writeFileSync(path.join(local, 'b.txt'), 'new\n'); git(local, 'switch', 'feature/mvp'); git(local, 'add', '.'); git(local, 'commit', '-m', 'three'); git(local, 'push', 'origin', 'feature/mvp');
    const again = (await ws.prepare(project, dev!, true))!;
    expect(again.path).toBe(w.path);
    expect(fs.readFileSync(path.join(w.path, 'wip.txt'), 'utf8')).toBe('half done');
    expect(git(w.path, 'log', '-1', '--format=%s', 'origin/feature/mvp')).toBe('three');
  });

  it('is handed to the turn of the agent with the code rules of its role, and a project without a repository gets none', async () => {
    const { local } = repo();
    // a team of its own: the helper's team already has a runtime that would take the turns
    const c = { team: new Team({ db: new Db(':memory:'), executors: { fake: new FakeExecutor() } }) };
    ensureBasics(c.team);
    const seen: { role: string; path?: string; write?: boolean; prompt: string }[] = [];
    const runtime = new Runtime(c.team, { run: async (spec) => { seen.push({ role: spec.role.name, path: spec.workspace?.path, write: spec.workspace?.write, prompt: spec.systemPrompt }); return { sessionId: 's', costUsd: 0, turns: 1, text: 'ок' }; } }, { workspaces: new Workspaces(path.join(tmp, 'home')), maxRunsPerHour: 1000 });
    const project = createProject(c.team, { name: 'Код', goal: 'цель', repoPath: local, executor: 'fake', baseBranch: 'feature/mvp', start: false });
    const dev = c.team.agents(project.id).find((a) => c.team.role(a.roleId).name === 'developer')!; const pm = c.team.pm(project.id)!;
    c.team.wake(dev.id, 'owner_note', { text: 'почини' }); c.team.wake(pm.id, 'owner_note', { text: 'посмотри' });
    await runtime.settle();
    const d = seen.find((s) => s.role === 'developer')!; const p = seen.find((s) => s.role === 'pm')!;
    expect(d.path && p.path && d.path !== p.path).toBe(true);
    expect(d.write).toBe(true); expect(p.write).toBe(false);
    expect(d.prompt).toContain('task_submit'); expect(p.prompt).toContain('ничего не правишь');
    expect(d.prompt).toContain('у тебя своя рабочая копия');

    const bare = createProject(c.team, { name: 'Без кода', goal: 'цель', executor: 'fake', start: false });
    c.team.wake(c.team.pm(bare.id)!.id, 'owner_note', { text: 'привет' });
    await runtime.settle();
    expect(seen[seen.length - 1]!.path).toBeUndefined();
    expect(seen[seen.length - 1]!.prompt).not.toContain('# Код');
  });

  it('refuses the irreversible commands by name', () => {
    const d = denyList('feature/mvp');
    for (const x of ['Bash(sudo *)', 'Bash(git push --force*)', 'Bash(gh pr merge*)', 'Bash(git push origin develop)', 'Bash(git push origin main *)', 'Bash(git push * HEAD:feature/mvp*)']) expect(d).toContain(x);
  });
});
