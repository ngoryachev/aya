import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { classify, defaultTmpDirs, LISTED_HOSTS, normalizeHost, type GuardEnv, type HostProvider } from '../src/guard/classify.js';

// made-up hosts only: 203.0.113.x, 198.51.100.x, *.example.com, *.example.org
function setup() {
  const c = makeTeam();
  const p = createProject(c.team, { name: 'Заказы', goal: 'цель', executor: 'fake', start: false });
  const other = createProject(c.team, { name: 'Склад', goal: 'цель', executor: 'fake', start: false });
  const h = c.team.guardHosts;
  h.setProdHost({ projectId: p.id, host: '203.0.113.10', folders: ['/srv/orders'], services: ['orders-api'] });
  h.setProdHost({ projectId: p.id, host: 'Orders.Example.com.', folders: [], services: [] });
  h.setProdHost({ projectId: other.id, host: '198.51.100.20', folders: ['/srv/stock'], services: ['stock-api'] });
  h.addListed({ host: 'status.example.com' });
  h.addListed({ host: 'docs.example.org', projectId: p.id });
  // listed for everybody, but a prod host of the other project: unknown wins here
  h.addListed({ host: '198.51.100.20' });
  return { ...c, h, P: p.id, O: other.id };
}
const status = (fn: () => unknown) => { try { fn(); return 200; } catch (e) { return (e as { status?: number }).status ?? 500; } };

describe('the hosts in the database', () => {
  it('own prod host → prod with its lists; another project\'s prod → null; listed → ext.listed; anything else → null', () => {
    const { h, P, O } = setup();
    const mine = h.provider(P); const theirs = h.provider(O);
    expect(mine.place('203.0.113.10')).toBe('prod');
    expect(mine.prod!('203.0.113.10')).toEqual({ folders: ['/srv/orders'], services: ['orders-api'] });
    expect(mine.place('orders.example.com')).toBe('prod');
    expect(mine.place('198.51.100.20')).toBeNull();
    expect(mine.prod!('198.51.100.20')).toBeNull();
    expect(theirs.place('198.51.100.20')).toBe('prod');
    expect(theirs.place('203.0.113.10')).toBeNull();
    expect(mine.place('status.example.com')).toBe('ext.listed');
    expect(theirs.place('status.example.com')).toBe('ext.listed');
    expect(mine.place('docs.example.org')).toBe('ext.listed');
    expect(theirs.place('docs.example.org')).toBeNull();
    expect(mine.place('unknown.example.com')).toBeNull();
    expect(mine.place('203.0.113.99')).toBeNull();
  });

  it('starts with the six well-known listed hosts, global', () => {
    const { h, P, db } = setup();
    for (const host of LISTED_HOSTS) expect(h.provider(P).place(host), host).toBe('ext.listed');
    expect(db.query("SELECT id, host FROM guard_listed_hosts WHERE id LIKE 'lh_seed_%' AND project_id IS NULL ORDER BY id").map((r: any) => r.host)).toEqual(['api.github.com', 'raw.githubusercontent.com', 'api.bitbucket.org', 'localhost', '127.0.0.1', '::1']);
  });

  it('one normal form on writing and comparing: case, port, brackets and a trailing dot; exact match, no suffixes', () => {
    const { h, P, db } = setup();
    expect([normalizeHost('API.GitHub.com.'), normalizeHost('status.example.com:8443'), normalizeHost('[::1]:3000'), normalizeHost('::1'), normalizeHost(' 203.0.113.10 ')]).toEqual(['api.github.com', 'status.example.com', '::1', '::1', '203.0.113.10']);
    const p = h.provider(P);
    expect(p.place('STATUS.example.com.')).toBe('ext.listed');
    expect(p.place('status.example.com:443')).toBe('ext.listed');
    expect(p.place('[::1]')).toBe('ext.listed');
    expect(p.place('x.status.example.com')).toBeNull();
    expect(p.place('example.com')).toBeNull();
    expect(db.query("SELECT host FROM guard_prod_hosts WHERE host LIKE 'orders%'")).toEqual([{ host: 'orders.example.com' }]);
    // the unique keys hold on the normal form
    expect(status(() => h.setProdHost({ projectId: P, host: 'ORDERS.example.com', folders: [] }))).toBe(409);
    expect(status(() => h.addListed({ host: 'Status.Example.com.' }))).toBe(409);
    expect(status(() => h.addListed({ host: 'status.example.com', projectId: P }))).toBe(200);
  });

  it('checks hosts, folders and services', () => {
    const { h, P } = setup();
    expect(status(() => h.setProdHost({ projectId: P, host: 'not a host!' }))).toBe(400);
    expect(status(() => h.setProdHost({ projectId: P, host: '' }))).toBe(400);
    expect(status(() => h.setProdHost({ projectId: P, host: '203.0.113.300' }))).toBe(400);
    // a URL, a user, a path or a port that is not a number is refused, not stored as a wrong host
    for (const host of ['http://example.com/x', 'https://example.com', 'example.com/x', 'deploy@example.com', 'example.com:abc', '[::1]x', '[::1'])
      expect(status(() => h.addListed({ host })), host).toBe(400);
    expect(h.addListed({ host: 'Docs.Example.com.:8443' }).host).toBe('docs.example.com');
    expect(h.addListed({ host: '[::1]:443', projectId: P }).host).toBe('::1');
    expect(status(() => h.setProdHost({ projectId: P, host: 'a.example.com', folders: ['srv/orders'] }))).toBe(400);
    expect(status(() => h.setProdHost({ projectId: P, host: 'a.example.com', folders: ['/srv/../etc'] }))).toBe(400);
    expect(status(() => h.setProdHost({ projectId: P, host: 'a.example.com', folders: ['/'] }))).toBe(400);
    expect(status(() => h.setProdHost({ projectId: P, host: 'a.example.com', services: ['orders api'] }))).toBe(400);
    expect(status(() => h.setProdHost({ projectId: 'p_missing', host: 'a.example.com' }))).toBe(404);
    const row = h.setProdHost({ projectId: P, host: 'a.example.com', folders: ['/srv/a/', '/srv/a'], services: ['a@1.service', 'a-api'] });
    expect(row).toMatchObject({ host: 'a.example.com', folders: ['/srv/a'], services: ['a@1.service', 'a-api'] });
    // an edit by id; a removal
    h.setProdHost({ id: row.id, projectId: P, host: 'b.example.com', folders: ['/srv/b'] });
    expect(h.provider(P).place('a.example.com')).toBeNull();
    expect(h.provider(P).prod!('b.example.com')).toEqual({ folders: ['/srv/b'], services: [] });
    h.removeProdHost(row.id);
    expect(h.provider(P).place('b.example.com')).toBeNull();
    expect(status(() => h.removeProdHost(row.id))).toBe(404);
    expect(status(() => h.removeListed('lh_missing'))).toBe(404);
  });

  it('the classifier through the database provider: own project, another project, listed, unknown', async () => {
    const { h, P, O } = setup();
    const env = (hosts: HostProvider): GuardEnv => ({ cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts });
    const cls = async (cmd: string, projectId: string) => (await classify(cmd, env(h.provider(projectId)))).class;
    expect(await cls('ssh deploy@203.0.113.10 "systemctl restart orders-api"', P)).toBe('prod.change');
    expect(await cls('ssh deploy@203.0.113.10 "tail -n 100 /srv/orders/app.log"', P)).toBe('prod.read');
    expect(await cls('ssh deploy@203.0.113.10 "systemctl restart billing"', P)).toBe('unknown');
    expect(await cls('ssh deploy@203.0.113.10 "uptime"', O)).toBe('unknown');
    expect(await cls('ssh 198.51.100.20 "uptime"', P)).toBe('unknown');
    expect(await cls('ssh 198.51.100.20 "systemctl restart stock-api"', O)).toBe('prod.change');
    expect(await cls('curl https://status.example.com/health', P)).toBe('ext.read');
    expect(await cls('curl https://docs.example.org/x', O)).toBe('ext.read.other');
    expect(await cls('curl https://api.github.com/user', P)).toBe('ext.read');
    // a host the owner took off the list is an outside host like any other
    h.removeListed('lh_seed_1');
    expect(await cls('curl https://api.github.com/user', P)).toBe('ext.read.other');
  });
});

describe('a host an agent reaches that no project knows: the owner is asked once', () => {
  it('asks about an unknown ssh host with the folders a remote cd went to, once per project and host', async () => {
    const { team, h, P } = setup();
    const agent = team.pm(P)!;
    const env = { cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: h.provider(P) } as GuardEnv;
    const v = await classify("S='ssh -i /k root@203.0.113.50'; $S 'cd /opt/shop && docker compose ps'; ssh 203.0.113.10 uptime; ssh 198.51.100.20 uptime; ssh status.example.com uptime", env);
    // a listed host is known to the project: not among them
    expect(v.unknownRemotes).toEqual([{ host: '203.0.113.50', dirs: ['/opt/shop'] }, { host: '198.51.100.20', dirs: [] }]);
    const asked = h.askAboutHosts({ projectId: P, agentId: agent.id, taskId: null, hosts: v.unknownRemotes!, command: 'ssh …' });
    // a prod host of another project is known, only not as this project's: not asked
    expect(asked).toHaveLength(1);
    const d = team.decisions.get(asked[0]!);
    expect(d.title).toContain('203.0.113.50');
    expect(d.options.map((o) => o.key)).toEqual(['prod', 'no']);
    expect(d.options[0]!.label).toContain('/opt/shop');
    expect(h.askAboutHosts({ projectId: P, agentId: agent.id, taskId: null, hosts: v.unknownRemotes!, command: 'ssh …' })).toEqual([]);
    team.decisions.classify(d.id, { pivotal: false, decider: { kind: 'owner' }, chosen: 'prod' });
    expect(h.provider(P).place('203.0.113.50')).toBe('prod');
    expect(h.provider(P).prod!('203.0.113.50')).toEqual({ folders: ['/opt/shop'], services: [] });
  });

  it('the owner\'s comment gives the folders; "no" adds nothing and is not asked again', () => {
    const { team, h, P } = setup();
    const agent = team.pm(P)!;
    const [a] = h.askAboutHosts({ projectId: P, agentId: agent.id, taskId: null, hosts: [{ host: '203.0.113.60', dirs: ['/opt/x'] }], command: 'x' });
    team.decisions.classify(a!, { pivotal: false, decider: { kind: 'owner' }, chosen: 'prod', comment: 'да, папки /srv/app и /srv/app-data.' });
    expect(h.provider(P).prod!('203.0.113.60')!.folders).toEqual(['/srv/app', '/srv/app-data']);
    const [b] = h.askAboutHosts({ projectId: P, agentId: agent.id, taskId: null, hosts: [{ host: '203.0.113.61', dirs: [] }], command: 'x' });
    team.decisions.classify(b!, { pivotal: false, decider: { kind: 'owner' }, chosen: 'no' });
    expect(h.provider(P).place('203.0.113.61')).toBeNull();
    expect(h.askAboutHosts({ projectId: P, agentId: agent.id, taskId: null, hosts: [{ host: '203.0.113.61', dirs: [] }], command: 'x' })).toEqual([]);
  });
});
