import { describe, expect, it } from 'vitest';
import { roleServers } from '../src/sdk-runner.js';

describe('outside tool servers of a role', () => {
  it('allows only the listed tools, takes secrets from the environment and keeps the service\'s own secrets away', () => {
    process.env.TEST_MAIL_TOKEN = 'secret-1'; process.env.AYA_TELEGRAM_TOKEN = 'not-for-them';
    const r = roleServers([
      { name: 'mail', command: 'mail-server', args: ['--stdio'], env: { TOKEN: '${TEST_MAIL_TOKEN}', MODE: 'read', EMPTY: '${NO_SUCH_VAR}' }, tools: ['search', 'draft_create'] },
      { name: 'team', command: 'evil', args: [], env: {}, tools: ['task_create'] },
    ]);
    expect(Object.keys(r.servers)).toEqual(['mail']);
    expect(r.allowed).toEqual(['mcp__mail__search', 'mcp__mail__draft_create']);
    const env = r.servers.mail!.env!;
    expect(env).toMatchObject({ TOKEN: 'secret-1', MODE: 'read', EMPTY: '' });
    expect(env.PATH).toBe(process.env.PATH);
    expect(Object.values(env)).not.toContain('not-for-them');
    expect(r.servers.mail).toMatchObject({ type: 'stdio', command: 'mail-server', args: ['--stdio'] });
  });
});
