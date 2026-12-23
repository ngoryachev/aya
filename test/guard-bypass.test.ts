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
