import { describe, expect, it } from 'vitest';
import { classify, defaultTmpDirs, LISTED_HOSTS, type GuardEnv } from '../src/guard/classify.js';
import { staticHosts } from '../src/guard/hosts.js';

const HOSTS = staticHosts({ prod: { '203.0.113.10': { folders: ['/srv/orders'], services: ['orders-api'] } }, listed: [...LISTED_HOSTS] });
const env = (): GuardEnv => ({ cwd: '/opt/demo/wc', tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: HOSTS });
const cls = async (cmd: string) => (await classify(`ssh 203.0.113.10 "${cmd}"`, env())).class;

describe('classifier: grep -d/--directories value abbreviated on a prod host', () => {
  // GNU grep parses the -d/--directories value with argmatch, which takes an unambiguous prefix:
  // `grep -d rec x` and `grep --dir=rec x` (checked with GNU grep 3.7) search the remote working directory, like -r
  it('an abbreviated "recurse" value without a file searches where it stands', async () => {
    for (const cmd of ['grep -d rec x', 'grep -drecurs x', 'grep --dir=rec x', 'grep --directories=recu x'])
      expect(await cls(cmd), cmd).toBe('unknown');
  });
  it('the full value is already unknown', async () => {
    for (const cmd of ['grep -d recurse x', 'grep --directories=recurse x']) expect(await cls(cmd), cmd).toBe('unknown');
  });
});
