import { describe, expect, it } from 'vitest';
import { classify, defaultTmpDirs, LISTED_HOSTS, type GuardEnv } from '../src/guard/classify.js';
import { staticHosts } from '../src/guard/hosts.js';

const HOSTS = staticHosts({ prod: { '203.0.113.10': { folders: ['/srv/orders'], services: ['orders-api'] } }, listed: [...LISTED_HOSTS] });
const env = (): GuardEnv => ({ cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: HOSTS });
const cls = async (cmd: string) => (await classify(`ssh 203.0.113.10 "${cmd}"`, env())).class;

describe('classifier: journalctl on a prod host, long options abbreviated', () => {
  // journalctl parses options with getopt_long, which takes any unambiguous prefix of a long option:
  // `journalctl --cursor-f=/tmp/x -n1` creates /tmp/x on systemd 249, and `--rot` rotates the journal
  it('an abbreviated option that writes a file or changes the journal is not a read', async () => {
    for (const cmd of ['journalctl --cursor-f=/etc/x -n 1', 'journalctl --cursor-fi /etc/x', 'journalctl --rot', 'journalctl --flu'])
      expect(await cls(cmd), cmd).not.toBe('prod.read');
  });
  it('an abbreviated file option is checked against the folders too', async () => {
    for (const cmd of ['journalctl --fil=/root/x.journal', 'journalctl --direc /root/j'])
      expect(await cls(cmd), cmd).toBe('unknown');
  });
  it('the unabbreviated forms keep working', async () => {
    expect(await cls('journalctl --cursor-file=/etc/x -n 1')).toBe('unknown');
    expect(await cls('journalctl -u orders-api -n 50')).toBe('prod.read');
  });
});
