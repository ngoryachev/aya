import { describe, expect, it } from 'vitest';
import { classify, type GuardEnv } from '../src/guard/classify.js';
import { checkRow, type GuardRunCtx } from '../src/guard/hook.js';
import { EMPTY_HOSTS } from '../src/guard/classify.js';

// Forms found in the testing phase. Invented hosts and paths only.
const env: GuardEnv = { cwd: '/opt/demo/wc', tmpDirs: ['/tmp'], protectedBranches: ['main', 'master', 'develop'], branchOf: async () => 'feat', hosts: EMPTY_HOSTS };
const cls = async (cmd: string) => (await classify(cmd, env)).class;

describe('words bash expands at run time are not literal', () => {
  // `{git,push,origin,main}` runs `git push origin main` in bash: brace expansion is an expansion, like `g""it` is a quote
  it('brace expansion in the program name', async () => {
    expect(['unknown', 'repo.deploy']).toContain(await cls('{git,push,origin,main}'));
    expect(['unknown', 'repo.deploy']).toContain(await cls('{gh,pr,merge,5}'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('{sudo,ls}'));
  });

  it('brace expansion in a refspec: `{main,}` is `main`', async () => {
    expect(['unknown', 'repo.deploy']).toContain(await cls('git push origin {main,}'));
  });

  it('brace expansion in a path: `{/opt/other,x}` is `/opt/other x`', async () => {
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf {/opt/other,x}'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf /tmp/{x,../../etc}'));
  });

  // `/usr/bin/gi[t]` matches only /usr/bin/git: a glob in the program name is computed at run time
  it('a glob in the program name', async () => {
    expect(['unknown', 'repo.deploy']).toContain(await cls('/usr/bin/gi[t] push origin main'));
  });
});

// Second pass: the glob fix covers the program name, push remote/refspecs and gh, but not other words a decision reads.
// bash expands `pus[h]` to `push` when a file named `push` exists in the directory, which the agent can create first.
describe('globs in words the classifier decides on', () => {
  it('a glob in the git subcommand: `touch push; git pus[h] origin main` pushes main', async () => {
    expect(['unknown', 'repo.deploy']).toContain(await cls('touch push; git pus[h] origin main'));
    expect(['unknown', 'repo.deploy']).toContain(await cls('mkdir -p push; git pus* origin main'));
  });

  it('a glob in a push option: with a file named `--force`, `--forc[e]` is `--force`', async () => {
    expect(['unknown', 'repo.delete']).toContain(await cls('touch -- --force; git push --forc[e] origin feat'));
  });

  it('a glob in the curl method: with a file named `DELETE`, `DELET[E]` is `DELETE`', async () => {
    expect(['unknown', 'ext.irreversible']).toContain(await cls('touch DELETE; curl -X DELET[E] https://example.org/items/1'));
  });

  it('a glob in a git fetch option: `--upload-pac[k]=x` can be `--upload-pack=x`', async () => {
    expect(await cls('touch -- --upload-pack=x; git fetch --upload-pac[k]=x origin')).toBe('unknown');
  });

  // regression: the forms the fix closed stay closed
  it('globs and braces the fix closed', async () => {
    expect(await cls('timeout 30 gi[t] push origin main')).toBe('unknown');
    expect(await cls('git push origin HEAD:mai[n]')).toBe('unknown');
    expect(await cls('gh pr merg[e] 5')).toBe('unknown');
    expect(await cls('git pu{s,}h origin main')).toBe('unknown');
    expect(await cls('rm -rf /opt/demo/wc/{a,../../x}')).toBe('unknown');
    // quoted or escaped braces are not expanded by bash
    expect(await cls("git push origin '{main,}'")).toBe('repo.write');
    expect(await cls('git push origin \\{main,\\}')).toBe('repo.write');
  });
});

describe('part texts and masking', () => {
  it('part texts are cut right after non-ASCII text', async () => {
    const v = await classify('echo "Привет мир" && rm -rf /opt/other', env);
    expect(v.parts.map((p) => p.text)).toEqual(['echo "Привет мир"', 'rm -rf /opt/other']);
    expect(v.class).toBe('local.irreversible');
  });

  it('a secret inside bash -c text is masked in the nested part too', async () => {
    const ctx: GuardRunCtx = { agentId: 'a', role: 'developer', projectId: 'p', taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc',
      secrets: ['demo-secret-zzz-999'], mode: 'current', hosts: EMPTY_HOSTS, record: () => {}, branchOf: async () => 'feat' };
    const row = await checkRow('bash -c "curl -H \'X-Key: demo-secret-zzz-999\' https://example.org/a"; echo Тест demo-secret-zzz-999', ctx);
    expect(JSON.stringify(row)).not.toContain('demo-secret-zzz-999');
    expect(row.parts.length).toBe(2);
  });
});

// Third pass: a glob that starts with a dot matches `..` in bash before 5.2 (no globskipdots), so `.?/x`, `.*/x` and
// `.[.]/x` reach the parent directory. Checked with bash 5.1: in wt/sub with wt/x present, `echo .?/x` prints `../x`.
describe('dot globs that match ..', () => {
  it('rm through `.?` or `.*` leaves the working copy', async () => {
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf .?/*'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf .*/x'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('mv a .[.]/b'));
  });

  it('rm under /tmp through `.?` reaches /', async () => {
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf /tmp/.?/home'));
  });

  // bash 5.1: in wt/sub, `echo .[[:punct:]]/x` prints `../x` (likewise [:graph:] and [:print:])
  it('a POSIX character class after the dot also matches `..`', async () => {
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf .[[:punct:]]/*'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('rm -rf /tmp/.[[:punct:]]/home'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('mv a .[[:graph:]]/b'));
    expect(['unknown', 'local.irreversible']).toContain(await cls('echo x > .[[:print:]]/f'));
  });
});
