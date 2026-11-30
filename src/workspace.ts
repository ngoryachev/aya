import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Agent, Project } from './types.js';

const run = promisify(execFile);

/**
 * Where the agents work with the code. The team keeps its own clone of the project's repository and gives every agent
 * a working copy of its own on the project's branch: the agent reads, builds, tests and commits there like a person
 * would. What an agent may not do with it is a matter of the team's rules and a short list of refused commands, not of
 * a layer between the agent and its tools.
 */
export interface Workspace {
  /** The agent's own working copy. */
  path: string;
  /** Whether the agent's role changes files. Everyone gets a shell to look around. */
  write: boolean;
  /** What the agent's shell needs on top of the service's environment (the token `git push` and `gh` run with). */
  env: Record<string, string>;
  /** Shell commands refused whatever the rules say: the irreversible ones. */
  deny: string[];
}

// the token comes from the environment at the moment of the call: nothing is written to disk
const CREDENTIAL_HELPER = '!f() { test -n "$GH_TOKEN" && echo username=x-access-token && echo "password=$GH_TOKEN"; }; f';

export function denyList(baseBranch: string | null): string[] {
  const guarded = ['main', 'master', 'develop', ...(baseBranch ? [baseBranch] : [])];
  return [
    'Bash(sudo *)', 'Bash(git push --force*)', 'Bash(git push -f*)', 'Bash(git push * --force*)', 'Bash(git push * -f*)', 'Bash(git push * --delete*)', 'Bash(git push * :*)',
    'Bash(gh pr merge*)', 'Bash(gh repo delete*)', 'Bash(gh api * -X DELETE*)',
    ...guarded.flatMap((b) => [`Bash(git push origin ${b})`, `Bash(git push origin ${b} *)`, `Bash(git push * HEAD:${b}*)`, `Bash(git push -u origin ${b})`]),
  ];
}

export class Workspaces {
  private preparing = new Map<string, Promise<void>>();
  constructor(private home: string, private opts: { token?: (ghUser: string) => Promise<string | null> } = {}) {}

  private clone(p: Project) { return path.join(this.home, 'repos', p.id); }
  private copy(p: Project, a: Agent) { return path.join(this.home, 'work', p.id, a.id); }

  private async token(p: Project): Promise<string | null> {
    if (!p.ghUser) return null;
    if (this.opts.token) return this.opts.token(p.ghUser);
    try { return (await run('gh', ['auth', 'token', '--user', p.ghUser], { timeout: 15_000 })).stdout.trim() || null; } catch { return null; }
  }

  private git(cwd: string, args: string[], token: string | null, timeout = 600_000) {
    return run('git', ['-c', `credential.helper=${CREDENTIAL_HELPER}`, ...args], { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(token ? { GH_TOKEN: token } : {}) } });
  }

  /** The team's clone: made once from the project's repository (its objects are borrowed locally, then copied), fetched before every turn. */
  private async ensureClone(p: Project, token: string | null): Promise<string> {
    const dir = this.clone(p);
    const prev = this.preparing.get(dir);
    const job = (prev ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!fs.existsSync(path.join(dir, '.git'))) {
        const origin = (await run('git', ['remote', 'get-url', 'origin'], { cwd: p.repoPath! }).catch(() => ({ stdout: '' }))).stdout.trim() || p.repoPath!;
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.rmSync(dir, { recursive: true, force: true });
        await this.git(path.dirname(dir), ['clone', '--no-checkout', '--reference-if-able', p.repoPath!, '--dissociate', origin, dir], token, 1_800_000);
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
   * The agent's working copy, ready for a turn. A new one starts at the project's branch; an existing one is left as
   * the agent left it: unfinished work survives between turns.
   */
  async prepare(p: Project, a: Agent, write: boolean): Promise<Workspace | null> {
    if (!p.repoPath || !fs.existsSync(p.repoPath)) return null;
    const token = await this.token(p);
    const clone = await this.ensureClone(p, token);
    const dir = this.copy(p, a);
    if (!fs.existsSync(path.join(dir, '.git'))) {
      const head = p.baseBranch ? `origin/${p.baseBranch}` : (await run('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], { cwd: clone }).catch(() => ({ stdout: 'origin/HEAD' }))).stdout.trim();
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      await run('git', ['worktree', 'prune'], { cwd: clone });
      await run('git', ['worktree', 'add', '--detach', dir, head], { cwd: clone, timeout: 600_000 });
    }
    return { path: dir, write, env: token ? { GH_TOKEN: token } : {}, deny: denyList(p.baseBranch) };
  }
}
