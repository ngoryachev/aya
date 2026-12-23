import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { createProject } from '../src/seed.js';
import { classify, defaultTmpDirs, type GuardEnv, type HostProvider } from '../src/guard/classify.js';
import { staticHosts, validHost } from '../src/guard/hosts.js';
import { checkRow, modelRow, shadowHook } from '../src/guard/hook.js';
import { DEFAULT_LEVELS } from '../src/guard/table.js';

/** Second pass over guard part 3: the grep/host fixes and the merge with part 2 (model rows carry a level). Made-up hosts only. */

const HOSTS: HostProvider = staticHosts({
  prod: { '203.0.113.10': { folders: ['/srv/orders'], services: ['orders-api'] } },
  listed: ['status.example.com'], foreign: ['198.51.100.20'],
});
const env = (o: Partial<GuardEnv> = {}): GuardEnv => ({ cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: HOSTS, ...o });
const onProd = async (cmd: string) => (await classify(`ssh deploy@203.0.113.10 "${cmd}"`, env())).class;
const status = (fn: () => unknown) => { try { fn(); return 200; } catch (e) { return (e as { status?: number }).status ?? 500; } };

describe('grep recursion on a prod host', () => {
  it('every spelling of recursion without a path reads the remote working directory', async () => {
    for (const cmd of ['grep -R password', 'grep -rn password', 'grep -nr password', 'grep --recursive password', 'grep --dereference-recursive password',
      'grep -d recurse password', 'grep --directories=recurse password', 'grep --directories recurse password', 'grep -drecurse password', 'grep password -r']) {
      expect(await onProd(cmd), cmd).toBe('unknown');
    }
  });
  it('recursion into a project folder or /var/log stays prod.read, and after a known cd too', async () => {
    expect(await onProd('grep -rn error /srv/orders')).toBe('prod.read');
    expect(await onProd('grep -r -e error /var/log/nginx')).toBe('prod.read');
    expect(await onProd('cd /srv/orders && grep -r error')).toBe('prod.read');
    expect(await onProd('grep -A3 -r error /srv/orders')).toBe('prod.read');
  });
  it('a value option in a cluster does not turn the pattern into a path, or a path into the pattern', async () => {
    expect(await onProd('grep -rm5 error /srv/orders')).toBe('prod.read');
    expect(await onProd('grep -rm 5 error /etc')).toBe('unknown');
    expect(await onProd('grep -re /etc/shadow /srv/orders')).toBe('prod.read');   // -e takes /etc/shadow as the pattern
    expect(await onProd('grep -ire root /etc/shadow')).toBe('unknown');           // with -e the positional is a file
    expect(await onProd('grep -d skip error')).toBe('prod.read');                 // no recursion: reads its input
  });
  it('tail and head value clusters', async () => {
    expect(await onProd('tail -fn100 /srv/orders/app.log')).toBe('prod.read');
    expect(await onProd('tail -fn 100 /etc/passwd')).toBe('unknown');
    expect(await onProd('head -c10 /var/log/syslog')).toBe('prod.read');
  });
});

describe('validHost after the URL fix', () => {
  it('keeps hosts with a numeric port and bracketed IPv6 with a port', () => {
    expect(validHost('Status.Example.com:8443')).toBe('status.example.com');
    expect(validHost('[2001:db8::1]:443')).toBe('2001:db8::1');
    expect(validHost('2001:db8::1')).toBe('2001:db8::1');
    expect(validHost('203.0.113.10:22')).toBe('203.0.113.10');
  });
  it('refuses a scheme, a path, a user, a query, an empty port and junk after the brackets', () => {
    for (const raw of ['https://status.example.com', 'status.example.com/x', 'deploy@203.0.113.10', 'status.example.com?x=1', 'status.example.com#a',
      'status.example.com:', '[2001:db8::1]x', '[2001:db8::1]:x', 'example.com:1:2']) {
      expect(status(() => validHost(raw)), raw).toBe(400);
    }
  });
  it('the console endpoints refuse a URL with 400', async () => {
    const c = makeTeam(); c.runner.scripts = {};
    const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
    const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    const post = async (path: string, body: unknown) => (await app.request(`/api${path}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) })).status;
    expect(await post('/guard/listed-hosts', { host: 'https://status.example.com/api', projectId: p.id })).toBe(400);
    expect(await post('/guard/prod-hosts', { projectId: p.id, host: 'http://203.0.113.10', folders: [], services: [] })).toBe(400);
  });
});

describe('the merge with part 2: levels on the model row', () => {
  const base = { agentId: 'a1', role: 'developer', projectId: 'p1', taskId: null, protectedBranches: ['main'], cwd: '/opt/demo/wc', secrets: ['s3cr3t'], mode: 'table' as const, hosts: HOSTS, branchOf: async () => 'feat' };

  it('modelRow takes the level of its own class, not the parser row\'s, and never copies the parser row\'s sample or review marks', async () => {
    const parser = await checkRow('x=git; $x push', { ...base, record: () => {} });
    expect(parser).toMatchObject({ class: 'unknown', level: 1 });
    const levels = { ...DEFAULT_LEVELS, 'repo.read': 3 as const };
    const m = modelRow({ ...parser, sample: true, reviewedBy: 'owner', reviewedAt: '2026-12-23T00:00:00.000Z' },
      { class: 'repo.read', parts: [], why: null }, base, levels);
    expect(m).toMatchObject({ source: 'model', checkId: parser.id, class: 'repo.read', level: 3, sample: false });
  });

  it('through the team: the model only tightens unknown, so its row is never at level 3 and never in the sample', async () => {
    const c = makeTeam(); c.runner.scripts = {}; (c.team as { random: () => number }).random = () => 0;
    const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
    const hook = shadowHook({ ...base, projectId: p.id, hosts: c.team.guardHosts.provider(p.id),
      table: { levels: () => c.team.guardTable.levels('developer', p.id) }, record: (row) => { c.team.guardTable.record(row); },
      model: { model: 'stub-model', classify: async () => 'repo.read' }, modelCache: null });
    const hook2 = shadowHook({ ...base, projectId: p.id, hosts: c.team.guardHosts.provider(p.id),
      table: { levels: () => c.team.guardTable.levels('developer', p.id) }, record: (row) => { c.team.guardTable.record(row); },
      model: { model: 'stub-model', classify: async () => 'repo.delete' }, modelCache: null });
    const out = await hook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'x=git; $x log' }, tool_use_id: 'tu1' } as never, 'tu1', { signal: new AbortController().signal });
    expect(out).toEqual({ continue: true });
    expect(await hook2({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'y=git; $y log' }, tool_use_id: 'tu2' } as never, 'tu2', { signal: new AbortController().signal })).toEqual({ continue: true });
    const rows = c.db.query<{ source: string; class: string; level: number; sample: number; command: string }>('SELECT source, class, level, sample, command FROM guard_checks ORDER BY command, source DESC');
    expect(rows.map((r) => [r.source, r.class, r.level, r.sample])).toEqual([['parser', 'unknown', 1, 0], ['model', 'unknown', 1, 0], ['parser', 'unknown', 1, 0], ['model', 'repo.delete', 1, 0]]);
  });
});
