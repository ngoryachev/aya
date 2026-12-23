import { describe, expect, it } from 'vitest';
import { Db } from '../src/db.js';
import { Team } from '../src/team.js';
import { ensureBasics, createProject } from '../src/seed.js';
import { classify, defaultTmpDirs, normalizeHost, type GuardEnv, type HostProvider } from '../src/guard/classify.js';
import { staticHosts, validHost } from '../src/guard/hosts.js';
import { effectiveLevel, localDayStart } from '../src/guard/table.js';
import type { GuardCheckRow } from '../src/guard/hook.js';
import { FakeExecutor } from './fakes.js';

/** Edge cases of guard part 3 the implementation's own tests do not cover. Only made-up hosts. */

const HOSTS: HostProvider = staticHosts({
  prod: { '203.0.113.10': { folders: ['/srv/orders'], services: ['orders-api'] } },
  listed: ['status.example.com'], foreign: ['198.51.100.20'],
});
const env = (o: Partial<GuardEnv> = {}): GuardEnv => ({ cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: HOSTS, ...o });
const cls = async (cmd: string) => (await classify(cmd, env())).class;
const onProd = (cmd: string) => cls(`ssh deploy@203.0.113.10 "${cmd}"`);

function setup(random: () => number = () => 0.99) {
  const db = new Db(':memory:');
  const team = new Team({ db, executors: { fake: new FakeExecutor() }, random });
  ensureBasics(team);
  const p = createProject(team, { name: 'Заказы', goal: 'цель', executor: 'fake', start: false });
  const other = createProject(team, { name: 'Склад', goal: 'цель', executor: 'fake', start: false });
  return { db, team, P: p.id, O: other.id };
}
const status = (fn: () => unknown) => { try { fn(); return 200; } catch (e) { return (e as { status?: number }).status ?? 500; } };

describe('prod host paths: boundaries and traversal', () => {
  it('a sibling folder sharing the prefix of a project folder or of /var/log is not inside', async () => {
    expect(await onProd('cat /srv/orders-secrets/key')).toBe('unknown');
    expect(await onProd('cat /var/logs/x')).toBe('unknown');
    expect(await onProd('cat /var/log2/x')).toBe('unknown');
  });
  it('.. that climbs out of an allowed folder is not inside', async () => {
    expect(await onProd('cat /var/log/../../etc/shadow')).toBe('unknown');
    expect(await onProd('cat /srv/orders/../billing/db.env')).toBe('unknown');
    expect(await onProd('cd /srv/orders && cat ../billing/db.env')).toBe('unknown');
    expect(await onProd('cd /srv/orders && cd .. && cat billing/db.env')).toBe('unknown');
  });
  it('one path outside among several makes the whole read unknown', async () => {
    expect(await onProd('head /var/log/syslog /etc/shadow')).toBe('unknown');
    expect(await onProd('grep -n error /var/log/syslog /etc/shadow')).toBe('unknown');
  });
  it('grep options with values do not hide a path, and the first positional is the pattern', async () => {
    expect(await onProd('grep -m 5 /etc/shadow /var/log/syslog')).toBe('prod.read');   // the pattern is /etc/shadow
    expect(await onProd('grep -e root /etc/shadow')).toBe('unknown');                  // with -e the first positional is a file
    expect(await onProd('tail -n 100 -f /srv/orders/app.log')).toBe('prod.read');
    expect(await onProd('tail -n100 /etc/passwd')).toBe('unknown');
  });
  it('a home path or another user\'s home is unknown', async () => {
    expect(await onProd('cat ~/.ssh/id_rsa')).toBe('unknown');
    expect(await onProd('cat ~root/.ssh/id_rsa')).toBe('unknown');
  });
  it('ls with no path and no known cd is unknown; after cd into a folder it is prod.read', async () => {
    expect(await onProd('ls')).toBe('unknown');
    expect(await onProd('cd /srv/orders && ls -la')).toBe('prod.read');
  });
  it('a grep that recurses without a path reads the remote working directory: not a known folder', async () => {
    // GNU grep -r without a file searches ".", which on the remote host is the login home, not a project folder
    expect(await onProd('grep -r password')).toBe('unknown');
  });
});

describe('prod host services', () => {
  it('a unit with .service matches the bare listed name, and an instance name does not', async () => {
    expect(await onProd('systemctl restart orders-api.service')).toBe('prod.change');
    expect(await onProd('systemctl restart orders-api-v2')).toBe('unknown');
  });
  it('several units: all must be listed', async () => {
    expect(await onProd('systemctl restart orders-api postgresql')).toBe('unknown');
  });
  it('compose with -f still finds the service names', async () => {
    expect(await onProd('docker compose -f /srv/orders/compose.yml restart orders-api')).toBe('prod.change');
    expect(await onProd('docker-compose -p orders up -d orders-api')).toBe('prod.change');
    expect(await onProd('docker compose restart')).toBe('unknown');
  });
  it('a non-prod remote keeps the old rules', async () => {
    expect(await cls('ssh 198.51.100.20 "systemctl restart anything"')).toBe('unknown');   // foreign prod: unknown place
  });
});

describe('host normalization', () => {
  it('lower case, no port, no brackets, no trailing dot; exact match only', () => {
    expect(normalizeHost('API.Example.COM.')).toBe('api.example.com');
    expect(normalizeHost('status.example.com:8443')).toBe('status.example.com');
    expect(normalizeHost('[::1]:8080')).toBe('::1');
    expect(normalizeHost('::1')).toBe('::1');
    expect(normalizeHost('203.0.113.10:22')).toBe('203.0.113.10');
    const p = staticHosts({ listed: ['status.example.com'] });
    expect(p.place('STATUS.example.com.')).toBe('ext.listed');
    expect(p.place('x.status.example.com')).toBe(null);
  });
  it('validHost rejects junk and keeps the normal form', () => {
    expect(validHost(' Status.Example.com. ')).toBe('status.example.com');
    expect(validHost('[2001:db8::1]')).toBe('2001:db8::1');
    expect(status(() => validHost(''))).toBe(400);
    expect(status(() => validHost('a b.example.com'))).toBe(400);
    expect(status(() => validHost('999.1.1.1'))).toBe(400);
  });
  it('validHost refuses a URL and a non-numeric port instead of storing a wrong host', () => {
    // a URL pasted into the console's host field: normalizeHost takes "http" as the host and ":"+rest as a port
    expect(status(() => validHost('http://example.com/x'))).toBe(400);
    expect(status(() => validHost('example.com:abc'))).toBe(400);
  });
});

describe('GuardHosts on the database', () => {
  it('the same host differently written is a duplicate (the unique key is on the normal form)', () => {
    const { team, P } = setup();
    team.guardHosts.setProdHost({ projectId: P, host: 'prod.example.com', folders: ['/srv/orders'] });
    expect(status(() => team.guardHosts.setProdHost({ projectId: P, host: 'PROD.example.com.:22' }))).toBe(409);
    team.guardHosts.addListed({ host: 'status.example.com' });
    expect(status(() => team.guardHosts.addListed({ host: 'Status.Example.com.' }))).toBe(409);
    // the same host for a project only is a separate row
    expect(status(() => team.guardHosts.addListed({ host: 'status.example.com', projectId: P }))).toBe(200);
  });
  it('a host listed for one project is not listed for another; the provider normalizes what it is asked', () => {
    const { team, P, O } = setup();
    team.guardHosts.addListed({ host: 'status.example.com', projectId: P });
    expect(team.guardHosts.provider(P).place('STATUS.EXAMPLE.COM:443')).toBe('ext.listed');
    expect(team.guardHosts.provider(O).place('status.example.com')).toBe(null);
  });
  it('a prod host of another project, also listed globally, is unknown here and prod there', () => {
    const { team, P, O } = setup();
    team.guardHosts.setProdHost({ projectId: O, host: '203.0.113.20', services: ['stock'] });
    team.guardHosts.addListed({ host: '203.0.113.20' });
    expect(team.guardHosts.provider(P).place('203.0.113.20')).toBe(null);
    expect(team.guardHosts.provider(P).prod?.('203.0.113.20')).toBe(null);
    expect(team.guardHosts.provider(O).place('203.0.113.20')).toBe('prod');
    expect(team.guardHosts.provider(O).prod?.('203.0.113.20')).toEqual({ folders: [], services: ['stock'] });
  });
  it('an edited prod host cannot move to another project, and removing the seeded listed host unlists it', () => {
    const { team, P, O } = setup();
    const row = team.guardHosts.setProdHost({ projectId: P, host: '203.0.113.10' });
    expect(status(() => team.guardHosts.setProdHost({ id: row.id, projectId: O, host: '203.0.113.10' }))).toBe(404);
    expect(team.guardHosts.provider(P).place('api.github.com')).toBe('ext.listed');
    team.guardHosts.removeListed('lh_seed_1');
    expect(team.guardHosts.provider(P).place('api.github.com')).toBe(null);
  });
  it('rejects relative or traversing folders and odd service names', () => {
    const { team, P } = setup();
    expect(status(() => team.guardHosts.setProdHost({ projectId: P, host: '203.0.113.11', folders: ['srv/orders'] }))).toBe(400);
    expect(status(() => team.guardHosts.setProdHost({ projectId: P, host: '203.0.113.11', folders: ['/srv/../etc'] }))).toBe(400);
    expect(status(() => team.guardHosts.setProdHost({ projectId: P, host: '203.0.113.11', folders: ['/'] }))).toBe(400);
    expect(status(() => team.guardHosts.setProdHost({ projectId: P, host: '203.0.113.11', services: ['a b'] }))).toBe(400);
    expect(team.guardHosts.setProdHost({ projectId: P, host: '203.0.113.11', folders: ['/srv/orders/'] }).folders).toEqual(['/srv/orders']);
  });
});

describe('the class table: allow_always against a project', () => {
  it('a project can only make an allow_always row stricter', () => {
    expect(effectiveLevel('repo.write', { role: 1, allowAlways: true })).toBe(3);
    expect(effectiveLevel('repo.write', { role: 1, project: 1, allowAlways: true })).toBe(1);
    expect(effectiveLevel('repo.write', { role: 1, project: 2, allowAlways: true })).toBe(2);
    expect(effectiveLevel('repo.write', { role: 1, project: 3, allowAlways: true })).toBe(3);
  });
  it('through the DB: allow_always on, a project override at 1 wins for that project only', () => {
    const { team, P, O } = setup();
    team.guardTable.setAllowAlways('ext.send', true);
    team.guardTable.setLevel('ext.send', 'developer', 1, P);
    expect(team.guardTable.decide('ext.send', 'developer', P)).toBe(1);
    expect(team.guardTable.decide('ext.send', 'developer', O)).toBe(3);
    expect(team.guardTable.decide('ext.send', 'pm', P)).toBe(3);
    expect(team.guardTable.decide('ext.send', 'some-custom-role', O)).toBe(3);
  });
  it('allow_always cannot be turned on for local either, but can always be turned off', () => {
    const { team } = setup();
    expect(status(() => team.guardTable.setAllowAlways('local', true))).toBe(400);
    expect(status(() => team.guardTable.setAllowAlways('unknown', false))).toBe(200);
    expect(status(() => team.guardTable.setAllowAlways('nope', false))).toBe(400);
  });
  it('a level for a project that does not exist, or a role that does not exist, is refused', () => {
    const { team } = setup();
    expect(status(() => team.guardTable.setLevel('repo.write', 'developer', 2, 'p_missing'))).toBeGreaterThanOrEqual(400);
    expect(status(() => team.guardTable.setLevel('repo.write', 'nobody', 2))).toBe(400);
    expect(status(() => team.guardTable.setLevel('repo.write', 'developer', 2.5))).toBe(400);
  });
});

describe('the spot check through record', () => {
  const row = (o: Partial<GuardCheckRow>): GuardCheckRow => ({
    id: `gc_${Math.random().toString(36).slice(2)}`, at: new Date().toISOString(), toolUseId: null, command: 'cat README.md', class: 'repo.read', parts: [],
    source: 'parser', decision: 'shadow', mode: 'current', agentId: 'a', role: 'developer', projectId: 'p', taskId: null, why: null,
    parserVersion: 'x', classesVersion: 1, level: 3, sample: false, ...o,
  });
  it('rows of yesterday do not count against today\'s cap', () => {
    const { team, db } = setup(() => 0);
    const now = new Date();
    const yesterday = new Date(Date.parse(localDayStart(now)) - 60_000).toISOString();
    for (let i = 0; i < 10; i++) db.insert('guard_checks', row({ at: yesterday, sample: true }));
    expect(team.guardTable.samplesToday(now)).toBe(0);
    expect(team.guardTable.record(row({}), now).sample).toBe(true);
  });
  it('level 2, level 1 and local rows are never sampled even with random 0', () => {
    const { team } = setup(() => 0);
    expect(team.guardTable.record(row({ level: 2 })).sample).toBe(false);
    expect(team.guardTable.record(row({ level: 1 })).sample).toBe(false);
    expect(team.guardTable.record(row({ class: 'local', level: 3 })).sample).toBe(false);
  });
  it('the cap holds across projects: the 11th row of the day is not sampled', () => {
    const { team } = setup(() => 0);
    const got = Array.from({ length: 12 }, (_, i) => team.guardTable.record(row({ projectId: i % 2 ? 'p1' : 'p2' })).sample);
    expect(got.filter(Boolean).length).toBe(10);
    expect(got.slice(10)).toEqual([false, false]);
  });
  it('reviewed can be set and taken back; an unknown row is 404', () => {
    const { team } = setup();
    const r = team.guardTable.record(row({ level: 2 }));
    expect(team.guardTable.markReviewed(r.id).reviewedBy).toBe('owner');
    expect(team.guardTable.markReviewed(r.id, false)).toEqual({ id: r.id, reviewedBy: null, reviewedAt: null });
    expect(status(() => team.guardTable.markReviewed('gc_missing'))).toBe(404);
  });
});
