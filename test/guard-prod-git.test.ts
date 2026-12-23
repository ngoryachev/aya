import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { classify, defaultTmpDirs, LISTED_HOSTS, type GuardEnv } from '../src/guard/classify.js';
import { staticHosts } from '../src/guard/hosts.js';

// a made-up prod host of the project with one folder and one service
const HOSTS = staticHosts({ prod: { '203.0.113.10': { folders: ['/srv/orders'], services: ['orders-api'] } }, listed: [...LISTED_HOSTS, 'status.example.com'] });
const env = (): GuardEnv => ({ cwd: os.tmpdir(), tmpDirs: defaultTmpDirs(), protectedBranches: ['main'], branchOf: async () => 'feat', hosts: HOSTS });
const cls = async (cmd: string) => (await classify(cmd, env())).class;

describe('git on a prod host of the project', () => {
  it('a read inside a project folder is prod.read', async () => {
    expect(await cls('ssh 203.0.113.10 "cd /srv/orders && git log -n 5"')).toBe('prod.read');
    expect(await cls('ssh 203.0.113.10 "git -C /srv/orders --no-pager status"')).toBe('prod.read');
  });

  it('a -c config that runs a program is not a read', async () => {
    // core.pager, core.fsmonitor and diff.external run a command of their own: not a read of the folder
    for (const cmd of ['cd /srv/orders && git -c core.pager=x log', 'cd /srv/orders && git -c core.fsmonitor=x status', 'git -C /srv/orders -c diff.external=x diff'])
      expect(await cls(`ssh 203.0.113.10 "${cmd}"`), cmd).not.toBe('prod.read');
    // on a non-prod remote the same command is already not a read
    expect(await cls('ssh status.example.com "git -c core.pager=x log"')).toBe('unknown');
  });

  it('git diff --no-index reads files outside the project folders', async () => {
    expect(await cls('ssh 203.0.113.10 "cd /srv/orders && git diff --no-index /etc/shadow /dev/null"')).toBe('unknown');
  });
});

describe('git diff without --no-index on a prod host', () => {
  // git diff compares two files on disk on its own (no --no-index needed) when a path lies outside the working tree
  it('a path outside the working tree is read like --no-index and must lie in the folders', async () => {
    for (const cmd of ['cd /srv/orders && git diff /etc/shadow /dev/null', 'git -C /srv/orders diff -- /etc/shadow /dev/null'])
      expect(await cls(`ssh 203.0.113.10 "${cmd}"`), cmd).toBe('unknown');
  });
});

describe('git diff resolves a relative operand against -C, not the remote cd', () => {
  // git runs from the -C directory, so `../../etc/shadow` there is /etc/shadow even when the remote cd is deep under /var/log
  it('a climbing operand that leaves the folders from the -C directory is unknown', async () => {
    for (const cmd of ['cd /var/log/journal/abc && git -C /srv/orders diff ../../etc/shadow /dev/null', 'cd /srv/orders/a/b/c && git -C /srv/orders diff ../../etc/shadow /dev/null'])
      expect(await cls(`ssh 203.0.113.10 "${cmd}"`), cmd).toBe('unknown');
  });
});
