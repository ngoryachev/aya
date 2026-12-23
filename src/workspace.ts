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
  /** Repositories of a project with several whose copy could not be made this turn: the others are there all the same. */
  failed?: { name: string; error: string }[];
}

// the token comes from the environment at the moment of the call: nothing is written to disk. Bitbucket Cloud takes
// its API token under a fixed user name; every other host is GitHub with the project's account
export const CREDENTIAL_HELPER = '!f() { test "$1" = get || exit 0; h=; while read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done; '
  + 'if [ "$h" = bitbucket.org ]; then test -n "$BITBUCKET_API_TOKEN" && echo username=x-bitbucket-api-token-auth && echo "password=$BITBUCKET_API_TOKEN"; '
  + 'else test -n "$GH_TOKEN" && echo username=x-access-token && echo "password=$GH_TOKEN"; fi; }; f';

/** The owner's keys a project's shell gets for Bitbucket Cloud: git over HTTPS and the REST API (basic auth: email and token). */
export const BITBUCKET_KEYS = ['BITBUCKET_EMAIL', 'BITBUCKET_API_TOKEN'] as const;
export const onBitbucket = (origin: string) => /^(https:\/\/([^@/]+@)?|ssh:\/\/git@|git@)bitbucket\.org[/:]/.test(origin);

/** Branches a push to which is a deploy: the usual main ones and the base branch of every repository of the project. */
export function protectedBranches(...baseBranches: (string | null | undefined)[]): string[] {
  return [...new Set(['main', 'master', 'develop', ...baseBranches.filter((b): b is string => !!b)])];
}

export function denyList(...baseBranches: (string | null)[]): string[] {
  const guarded = protectedBranches(...baseBranches);
  return [
    'Bash(sudo *)', 'Bash(git push --force*)', 'Bash(git push -f*)', 'Bash(git push * --force*)', 'Bash(git push * -f*)', 'Bash(git push * --delete*)', 'Bash(git push * :*)',
    'Bash(gh pr merge*)', 'Bash(gh repo delete*)', 'Bash(gh api * -X DELETE*)',
    ...guarded.flatMap((b) => [`Bash(git push origin ${b})`, `Bash(git push origin ${b} *)`, `Bash(git push * HEAD:${b}*)`, `Bash(git push -u origin ${b})`]),
  ];
}

export class Workspaces {
  private preparing = new Map<string, Promise<void>>();
  constructor(private home: string, private opts: { token?: (ghUser: string) => Promise<string | null>; secret?: (name: string) => string | undefined } = {}) {}

  /** Bitbucket keys, only for a project with a repository there: other projects' shells do not get them. */
  private async bitbucket(repos: Repo[]): Promise<Record<string, string>> {
    const origins = await Promise.all(repos.map((r) => run('git', ['remote', 'get-url', 'origin'], { cwd: r.path }).then((o) => o.stdout.trim(), () => '')));
    if (!origins.some(onBitbucket)) return {};
    const secret = this.opts.secret ?? ((n: string) => process.env[n]);
    return Object.fromEntries(BITBUCKET_KEYS.map((k) => [k, secret(k)]).filter((e): e is [string, string] => !!e[1]));
  }

  // the first repository keeps the places a project with one repository has always had
  private clone(p: Project, r: Repo, first: boolean) { return path.join(this.home, 'repos', first ? p.id : `${p.id}--${r.name}`); }
  private single(p: Project, a: Agent) { return path.join(this.home, 'work', p.id, a.id); }
  private area(p: Project, a: Agent) { return path.join(this.home, 'areas', p.id, a.id); }

  private async token(p: Project): Promise<string | null> {
    if (!p.ghUser) return null;
    if (this.opts.token) return this.opts.token(p.ghUser);
    try { return (await run('gh', ['auth', 'token', '--user', p.ghUser], { timeout: 15_000 })).stdout.trim() || null; } catch { return null; }
  }

  private git(cwd: string, args: string[], token: string | null, timeout = 600_000, keys: Record<string, string> = {}) {
    return run('git', ['-c', `credential.helper=${CREDENTIAL_HELPER}`, ...args], { cwd, timeout, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...keys, ...(token ? { GH_TOKEN: token } : {}) } });
  }

  /** The team's clone: made once from the project's repository (its objects are borrowed locally, then copied), fetched before every turn. */
  private async ensureClone(dir: string, source: string, token: string | null, keys: Record<string, string> = {}): Promise<string> {
    const prev = this.preparing.get(dir);
    const job = (prev ?? Promise.resolve()).catch(() => {}).then(async () => {
      if (!fs.existsSync(path.join(dir, '.git'))) {
        const origin = (await run('git', ['remote', 'get-url', 'origin'], { cwd: source }).catch(() => ({ stdout: '' }))).stdout.trim() || source;
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        fs.rmSync(dir, { recursive: true, force: true });
        await this.git(path.dirname(dir), ['clone', '--no-checkout', '--reference-if-able', source, '--dissociate', origin, dir], token, 1_800_000, keys);
        await run('git', ['config', 'credential.helper', CREDENTIAL_HELPER], { cwd: dir });
      } else {
        await this.git(dir, ['fetch', '--prune', 'origin'], token, 600_000, keys).catch(() => { /* offline: the agent works with what is there */ });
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
    const keys = await this.bitbucket(live.map(({ r }) => r));
    const many = repos.length > 1;
    const copies: { name: string; path: string }[] = []; const failed: { name: string; error: string }[] = [];
    for (const { r, first } of live) {
      // one repository that cannot be fetched (no access yet) does not take the shell away from the work in the others
      try { copies.push(await this.copy(p, a, r, first, many, token, keys)); }
      catch (e) { if (!many) throw e; failed.push({ name: r.name, error: (e instanceof Error ? e.message : String(e)).slice(0, 300) }); }
    }
    if (!copies.length) throw new Error(failed.map((f) => `${f.name}: ${f.error}`).join('; '));
    // keys the owner gave the project's agents for their work (a login to a staging admin, say), by name
    const secret = this.opts.secret ?? ((n: string) => process.env[n]);
    const given = Object.fromEntries((p.shellKeys ?? '').split(',').map((x) => x.trim()).filter(Boolean).flatMap((n) => { const v = secret(n); return v ? [[n, v]] : []; }));
    return { path: many ? this.area(p, a) : copies[0]!.path, copies, write, env: { ...given, ...keys, ...(token ? { GH_TOKEN: token } : {}) }, deny: denyList(...repos.map((r) => r.baseBranch)), ...(failed.length ? { failed } : {}) };
  }

  /** One repository's working copy for the agent: the team's clone fetched, the agent's worktree made if it has none. */
  private async copy(p: Project, a: Agent, r: Repo, first: boolean, many: boolean, token: string | null, keys: Record<string, string>): Promise<{ name: string; path: string }> {
    const clone = await this.ensureClone(this.clone(p, r, first), r.path, token, keys);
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
    return { name: r.name, path: dir };
  }
}
