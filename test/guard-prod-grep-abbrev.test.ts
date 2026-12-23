import { describe, expect, it } from 'vitest';
import { classify, defaultTmpDirs, LISTED_HOSTS, type GuardEnv } from '../src/guard/classify.js';
import { staticHosts } from '../src/guard/hosts.js';

const HOSTS = staticHosts({ prod: { '203.0.113.10': { folders: ['/srv/orders'], services: ['orders-api'] } }, listed: [...LISTED_HOSTS] });
const env = (): GuardEnv => ({ cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: HOSTS });
const cls = async (cmd: string) => (await classify(`ssh 203.0.113.10 "${cmd}"`, env())).class;

describe('classifier: grep on a prod host, long options abbreviated', () => {
  // GNU grep (3.7, checked locally) takes any unambiguous prefix: `grep --regex=root FILE` reads FILE with pattern root,
  // `grep --recursiv x` and `grep --dir=recurse x` search the remote working directory (the home)
  it('an abbreviated --regexp= makes the first word a file, which must lie in the folders', async () => {
    for (const cmd of ['grep --regex=root /etc/shadow', 'grep --rege=x /root/.env'])
      expect(await cls(cmd), cmd).toBe('unknown');
  });
  it('an abbreviated recursive option without a file searches where it stands', async () => {
    for (const cmd of ['grep --recursiv x', 'grep --dir=recurse x', 'grep --deref x'])
      expect(await cls(cmd), cmd).toBe('unknown');
  });
  it('the unabbreviated forms keep working', async () => {
    for (const cmd of ['grep --regexp=root /etc/shadow', 'grep --recursive x', 'grep --directories=recurse x'])
      expect(await cls(cmd), cmd).toBe('unknown');
    expect(await cls('grep --regexp=x /var/log/syslog')).toBe('prod.read');
  });
});
