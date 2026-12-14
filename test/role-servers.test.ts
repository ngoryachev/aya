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

  it('reaches a remote server over HTTP with the key in a header, not in the database', () => {
    process.env.TEST_BUILDER_TOKEN = 'secret-2';
    const r = roleServers([{ name: 'builder', url: 'https://builder.example/mcp', headers: { Authorization: 'Bearer ${TEST_BUILDER_TOKEN}' }, tools: ['list_flows'] }]);
    expect(r.servers.builder).toEqual({ type: 'http', url: 'https://builder.example/mcp', headers: { Authorization: 'Bearer secret-2' } });
    expect(r.allowed).toEqual(['mcp__builder__list_flows']);
  });
});

describe('web reading for a role', () => {
  it('does not take the team tools away when a role lists only web tools', async () => {
    const { toolsFor } = await import('../src/tools.js');
    const common = toolsFor('assistant', []).map((t) => t.name);
    expect(toolsFor('assistant', ['WebFetch', 'WebSearch']).map((t) => t.name)).toEqual(common);
    expect(toolsFor('assistant', ['owner_report', 'WebFetch']).map((t) => t.name)).toEqual(['owner_report']);
  });
});
