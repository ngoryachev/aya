import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mask, maskValues } from '../src/guard/mask.js';
import { checkRow, type GuardRunCtx } from '../src/guard/hook.js';
import { EMPTY_HOSTS } from '../src/guard/classify.js';
import { Secrets } from '../src/secrets.js';
import { makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';

const ctx = (secrets: string[], o: Partial<GuardRunCtx> = {}): GuardRunCtx => ({
  agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc', secrets, mode: 'current',
  hosts: EMPTY_HOSTS, record: () => {}, branchOf: async () => 'feat', ...o,
});

describe('masking', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('masks every value the shell may hold, in the command and in every part', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-mask-'));
    const { team } = makeTeam();
    team.secrets = new Secrets(path.join(dir, 'secrets.env'));
    team.secrets.set('DEMO_OWNER_KEY', 'owner-key-value-456');
    team.secrets.set('STAGING_LOGIN', 'shell-key-value-789');
    const p = createProject(team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    team.db.update('projects', p.id, { shellKeys: 'STAGING_LOGIN' });
    const values = maskValues({ wsEnv: { ANY_NAME: 'demo-secret-value-123' }, team, env: { GH_TOKEN: 'gh-env-token-000', BITBUCKET_API_TOKEN: 'bb-env-token-111', PATH: '/usr/bin' } });
    expect(values).toEqual(expect.arrayContaining(['demo-secret-value-123', 'owner-key-value-456', 'shell-key-value-789', 'gh-env-token-000', 'bb-env-token-111']));
    expect(values).not.toContain('/usr/bin');
    const cmd = 'curl -u demo-secret-value-123 https://example.org/a && echo owner-key-value-456 shell-key-value-789 | tee out.txt; echo gh-env-token-000 bb-env-token-111';
    const row = await checkRow(cmd, ctx(values));
    const all = JSON.stringify([row.command, row.parts, row.why]);
    for (const v of values) expect(all).not.toContain(v);
    expect(row.command).toBe('curl -u *** https://example.org/a && echo *** *** | tee out.txt; echo *** ***');
    expect(row.parts.map((x) => x.text)).toEqual(['curl -u *** https://example.org/a', 'echo *** ***', 'tee out.txt', 'echo *** ***']);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('masks what looks like a credential', () => {
    const cases: [string, string][] = [
      ['echo ghp_FAKEdemo000000000000', 'echo ***'],
      ['echo github_pat_FAKE_demo_000', 'echo ***'],
      ['echo gho_FAKE1 ghs_FAKE2 ghu_FAKE3', 'echo *** *** ***'],
      ['echo xoxb-000-FAKE-demo', 'echo ***'],
      ['curl -H "Authorization: bearer abc.def" https://example.org', 'curl -H "Authorization: ***" https://example.org'],
      ['curl -H "X: BEARER abc" https://example.org', 'curl -H "X: BEARER ***" https://example.org'],
      ["curl -H 'authorization: Basic YWJjOmRlZg==' https://example.org", "curl -H 'authorization: ***' https://example.org"],
      ['curl -H "AUTHORIZATION: x" https://example.org', 'curl -H "AUTHORIZATION: ***" https://example.org'],
      ['curl "https://example.org/a?token=abc&x=1"', 'curl "https://example.org/a?token=***&x=1"'],
      ['mysql --password=hunter2 -e x', 'mysql --password=*** -e x'],
      ['git clone https://user:pass@example.com/r.git', 'git clone https://***@example.com/r.git'],
    ];
    for (const [input, out] of cases) expect(mask(input, [])).toBe(out);
  });

  it('patterns mask at any length; a known value shorter than 4 characters is left as it is, silently', () => {
    expect(mask('x?token=ab', [])).toBe('x?token=***');
    expect(mask('echo ghp_x', [])).toBe('echo ***');
    expect(mask('echo Basic YQ==', [])).toBe('echo Basic ***');
    expect(mask('curl https://a:b@example.com', [])).toBe('curl https://***@example.com');
    const spies = (['log', 'warn', 'error', 'info', 'debug'] as const).map((m) => vi.spyOn(console, m));
    expect(mask('echo abc and abcd', ['abc', 'abcd'])).toBe('echo abc and ***');
    expect(maskValues({ wsEnv: { A: 'abc' }, env: {} })).toEqual(['abc']);
    for (const s of spies) expect(s).not.toHaveBeenCalled();
  });

  it('masks the reason too: a parse error quoting a token', async () => {
    const row = await checkRow('echo "ghp_FAKEdemo123 demo-secret-value-123', ctx(['demo-secret-value-123']));
    expect(row.class).toBe('unknown');
    expect(row.why).toMatch(/^parse error/);
    expect(JSON.stringify(row)).not.toMatch(/ghp_FAKEdemo123|demo-secret-value-123/);
  });

  it('an unquoted authorization header masks the credential, not the rest of the command', () => {
    expect(mask('curl -H Authorization:x https://example.org/a && rm -rf /opt/demo', [])).toBe('curl -H Authorization: *** https://example.org/a && rm -rf /opt/demo');
    expect(mask('http GET example.org Authorization:Token abc then', [])).toBe('http GET example.org Authorization: *** then');
  });

  it('test phase: an authorization header never leaks its credential, whatever the scheme or quoting', () => {
    for (const cmd of [
      'curl "--header=Authorization: ApiKey FAKEcred01" https://example.org/a',
      'curl -H "Proxy-Authorization: Custom FAKEcred02" https://example.org/a',
      'curl -H "X-A: 1, Authorization: Custom FAKEcred03" https://example.org/a',
      'curl -H Authorization:\\ Bearer\\ FAKEcred04 https://example.org/a',
      'curl -H Authorization:Bearer\\ FAKEcred05 https://example.org/a',
    ]) expect(mask(cmd, []), cmd).not.toMatch(/FAKEcred/);
  });

  it('test phase: a quoted authorization value is masked whole even when it holds a shell operator character or the quote is never closed', () => {
    for (const cmd of [
      'curl -H "Authorization: Custom key=a;sig=FAKEcred10" https://example.org/a',
      'curl -H "Authorization: Custom FAKEcred11|x" https://example.org/a',
      'curl -H "Authorization: ApiKey <FAKEcred23>" https://example.org/a',
      'curl -H "Authorization: ApiKey FAKEcred25',
    ]) expect(mask(cmd, []), cmd).not.toMatch(/FAKEcred/);
  });

  it('an authorization value follows the shell quoting: inner quotes, escaped quotes, a quoted argument after it', () => {
    expect(mask(`curl -H 'Authorization: Digest username="u", response="FAKEcred30"' https://example.org/a`, [])).toBe("curl -H 'Authorization: ***' https://example.org/a");
    expect(mask('curl -H "Authorization: X \\"FAKEcred31\\"" https://example.org/a', [])).toBe('curl -H "Authorization: ***" https://example.org/a');
    expect(mask("curl -H Authorization:FAKEcred32 https://example.org/a -d 'a=1'", [])).toBe("curl -H Authorization: *** https://example.org/a -d 'a=1'");
    expect(mask('curl -H Authorization:"Custom FAKEcred33" https://example.org/a', [])).toBe('curl -H Authorization: *** https://example.org/a');
    expect(mask('curl -H "Authorization: a" -H "Proxy-Authorization: b c" https://example.org/a', [])).toBe('curl -H "Authorization: ***" -H "Proxy-Authorization: ***" https://example.org/a');
  });

  it('test phase: an authorization value quoted inside $(…) within double quotes, or behind escaped quotes for eval, is masked whole in the logged row', async () => {
    for (const cmd of [
      'curl -H "$(echo "Authorization: ApiKey FAKEcred42 FAKEcred43")" https://example.org/a',
      'eval curl -H \\"Authorization: ApiKey FAKEcred40 FAKEcred41\\" https://example.org/a',
    ]) {
      const row = await checkRow(cmd, ctx([]));
      expect(row.command, cmd).not.toMatch(/FAKEcred/);
      expect(JSON.stringify(row.parts), cmd).not.toMatch(/FAKEcred/);
    }
  });

  it('test phase: an authorization value inside a nested quote that does not start the shell word is masked whole in the logged row', async () => {
    for (const cmd of [
      'curl -H "$(echo -e "X-Req: 1\\nAuthorization: Custom FAKEcred90 FAKEcred91")" https://example.org/a',
      'curl -H "$(echo " Authorization: Custom FAKEcred60 FAKEcred61")" https://example.org/a',
      'eval curl -H \\"X-Id: 1, Authorization: Custom FAKEcred96 FAKEcred97\\" https://example.org/a',
    ]) {
      const row = await checkRow(cmd, ctx([]));
      expect(row.command, cmd).not.toMatch(/FAKEcred/);
      expect(JSON.stringify(row.parts), cmd).not.toMatch(/FAKEcred/);
    }
  });

  it('test phase: a quote the flat scan misreads (a nested ${…:-"…"} default, an apostrophe in a comment) does not unmask the header value', async () => {
    for (const cmd of [
      'curl -H "${AUTH:-"X-Id: 1, Authorization: Custom FAKEcred01 FAKEcred02"}" https://example.org/a',
      "# don't log it\ncurl -H 'X-Id: 1, Authorization: Custom FAKEcred05 FAKEcred06' https://example.org/a",
      "# don't log it\ncurl -H ' Authorization: Custom FAKEcred07 FAKEcred08' https://example.org/a",
    ]) {
      const row = await checkRow(cmd, ctx([]));
      expect(row.command, cmd).not.toMatch(/FAKEcred/);
      expect(JSON.stringify(row.parts), cmd).not.toMatch(/FAKEcred/);
    }
  });

  it('a header line in a heredoc is masked to the end of the line', () => {
    expect(mask('cat <<EOF > /tmp/h\nAuthorization: Custom FAKEcred50 FAKEcred51\nX-Other: 1\nEOF', [])).toBe('cat <<EOF > /tmp/h\nAuthorization: ***\nX-Other: 1\nEOF');
    expect(mask('cat <<EOF\n  Proxy-Authorization: Custom FAKEcred52 x\nEOF', [])).not.toMatch(/FAKEcred/);
  });

  it('outside a plainly unquoted header the value is masked at least to the next quote or the end of the line', () => {
    for (const cmd of [
      'curl -H "$(echo -e "X-Req: 1\\nAuthorization: Custom FAKEcred90 FAKEcred91")" https://example.org/a',
      'curl -H "$(echo " Authorization: Custom FAKEcred60 FAKEcred61")" https://example.org/a',
      'eval curl -H \\"X-Id: 1, Authorization: Custom FAKEcred96 FAKEcred97\\" https://example.org/a',
      'curl -H "`echo X: 1, Authorization: Custom FAKEcred70 FAKEcred71`" https://example.org/a',
      'cat <<EOF > /tmp/h\nX-A: 1 Authorization: Custom FAKEcred80 FAKEcred81\nEOF',
    ]) expect(mask(cmd, []), cmd).not.toMatch(/FAKEcred/);
    for (const cmd of [
      'curl -H "${AUTH:-"X-Id: 1, Authorization: Custom FAKEcred01 FAKEcred02"}" https://example.org/a',
      "# don't log it\ncurl -H 'X-Id: 1, Authorization: Custom FAKEcred05 FAKEcred06' https://example.org/a",
      "# don't log it\ncurl -H ' Authorization: Custom FAKEcred07 FAKEcred08' https://example.org/a",
      'echo $HOME; curl -H X:1,Authorization:\\ Custom\\ FAKEcred09 https://example.org/a',
    ]) expect(mask(cmd, []), cmd).not.toMatch(/FAKEcred/);
    // the plainly unquoted header keeps the command after it readable
    expect(mask('curl -H Authorization:x https://example.org/a && rm -rf /opt/demo', [])).toBe('curl -H Authorization: *** https://example.org/a && rm -rf /opt/demo');
  });

  it('a longer value is masked before a shorter one it contains', () => {
    expect(mask('echo secret-value-long', ['secret', 'secret-value-long'])).toBe('echo ***');
  });
});
