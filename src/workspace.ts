import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Agent, Project, Repo } from './types.js';

const run = promisify(execFile);

/**
 * Where the agents work with the code. The team keeps its own clone of the project's repository and gives every agent
 * a working copy of its own on the project's branch: the agent reads, builds, tests and commits there like a person
 * would. What an agent may not do with it is a matter of the team's rules and a short list of refused commands, not of
 * a layer between the agent and its tools.
 */
export interface Workspace {
  /** Where the agent's turn starts: its working copy, or the directory with one working copy per repository. */
  path: string;
  /** The working copies by repository name. */
  copies: { name: string; path: string }[];
  /** Whether the agent's role changes files. Everyone gets a shell to look around. */
  write: boolean;
  /** What the agent's shell needs on top of the service's environment (the token `git push` and `gh` run with). */
  env: Record<string, string>;
  /** Shell commands refused whatever the rules say: the irreversible ones. */
  deny: string[];
}

// the token comes from the environment at the moment of the call: nothing is written to disk
const CREDENTIAL_HELPER = '!f() { test -n "$GH_TOKEN" && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';

export function denyList(...baseBranches: (string | null)[]): string[] {
  const guarded = [...new Set(['main', 'master', 'develop', ...baseBranches.filter((b): b is string => !!b)])];
  return [
    'Bash(sudo *)', 'Bash(git push --force*)', 'Bash(git push -f*)', 'Bash(git push * --force*)', 'Bash(git push * -f*)', 'Bash(git push * --delete*)', 'Bash(git push * :*)',
    'Bash(gh pr merge*)', 'Bash(gh repo delete*)', 'Bash(gh api * -X DELETE*)',
    ...guarded.flatMap((b) => [`Bash(git push origin ${b})`, `Bash(git push origin ${b} *)`, `Bash(git push * HEAD:${b}*)`, `Bash(git push -u origin ${b})`]),
  ];
}

export class Workspaces {
  private preparing = new Map<string, Promise<void>>();
  constructor(private home: string, private opts: { token?: (ghUser: string) => Promise<string | null> } = {}) {}

  // the first repository keeps the places a project with one repository has always had
  private clone(p: Project, r: Repo, first: boolean) { return path.join(this.home, 'repos', first ? p.id : `${p.id}--${r.name}`); }
  private single(p: Project, a: Agent) { return path.join(this.home, 'work', p.id, a.id); }
  private area(p: Project, a: Agent) { return path.join(this.home, 'areas', p.id, a.id); }

  private async token(p: Project): Promise<string | null> {
    if (!p.ghUser) return null;
    if (this.opts.token) return this.opts.token(p.ghUser);
    try { return (await run('gh', ['auth', 'token', '--user', p.ghUser], { timeout: 15_000 })).stdout.trim() || null; } catch { return null; }
  }

  private git(cwd: string, args: string[], token: string | null, timeout = 600_000) {
    return run('git', ['-c', `credential.helper=${CREDENTIAL_HELPER}`, ...args], { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(token ? { GH_TOKEN: token } : {}) } });
  }

  /** The team's clone: made once from the project's repository (its objects are borrowed locally, then copied), fetched before every turn. */
  private async ensureClone(dir: string, source: string, token: string | null): Promise<string> {
    const prev = this.preparing.get(dir);
    const job = (prev ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!fs.existsSync(path.join(dir, '.git'))) {
        const origin = (await run('git', ['remote', 'get-url', 'origin'], { cwd: source }).catch(() => ({ stdout: '' }))).stdout.trim() || source;
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.rmSync(dir, { recursive: true, force: true });
        await this.git(path.dirname(dir), ['clone', '--no-checkout', '--reference-if-able', source, '--dissociate', origin, dir], token, 1_800_000);
        await run('git', ['config', 'credential.helper', CREDENTIAL_HELPER], { cwd: dir });
      } else {
        await this.git(dir, ['fetch', '--prune', 'origin'], token).catch(() => { /* offline: the agent works with what is there */ });
      }
    });
    this.preparing.set(dir, job);
    await job;
    return dir;
  }

  /**
   * The agent's working copies, ready for a turn: one per repository of the project. A new copy starts at the
   * repository's branch; an existing one is left as the agent left it: unfinished work survives between turns.
   * With one repository the turn starts inside the copy; with several, in the directory that holds them by name.
   */
  async prepare(p: Project, a: Agent, write: boolean, repos: Repo[]): Promise<Workspace | null> {
    const live = repos.map((r, i) => ({ r, first: i === 0 })).filter(({ r }) => fs.existsSync(r.path));
    if (!live.length) return null;
    const token = await this.token(p);
    const many = repos.length > 1;
    const copies: { name: string; path: string }[] = [];
    for (const { r, first } of live) {
      const clone = await this.ensureClone(this.clone(p, r, first), r.path, token);
      const dir = many ? path.join(this.area(p, a), r.name) : this.single(p, a);
      if (!fs.existsSync(path.join(dir, '.git'))) {
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        await run('git', ['worktree', 'prune'], { cwd: clone });
        const old = this.single(p, a);
        // the project had one repository and got more: the copy the agent already has moves with its unfinished work
        if (many && first && fs.existsSync(path.join(old, '.git'))) await run('git', ['worktree', 'move', old, dir], { cwd: clone });
        else {
          const head = r.baseBranch ? `origin/${r.baseBranch}` : (await run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: clone }).catch(() => ({ stdout: 'origin/HEAD' }))).stdout.trim();
          await run('git', ['worktree', 'add', '--detach', dir, head], { cwd: clone, timeout: 600_000 });
        }
      }
      copies.push({ name: r.name, path: dir });
    }
    return { path: many ? this.area(p, a) : copies[0]!.path, copies, write, env: token ? { GH_TOKEN: token } : {}, deny: denyList(...repos.map((r) => r.baseBranch)) };
  }
}
