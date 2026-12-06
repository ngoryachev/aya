import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { Secrets } from '../src/secrets.js';
import { makeTeam } from './fakes.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { roleServers } from '../src/sdk-runner.js';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aya-secrets-')), 'keys', 'secrets.env');

describe('the owner\'s keys', () => {
  it('keeps values in a file only the owner reads, picks up changes made by hand, and falls back to the environment', () => {
    const file = tmpFile(); const s = new Secrets(file);
    expect(s.names()).toEqual([]);
    s.set('OWN_BOT', ' 123:abc ');
    expect(s.get('OWN_BOT')).toBe('123:abc');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(() => s.set('bad name', 'x')).toThrow(/имя ключа/);
    expect(() => s.set('MULTI', 'a\nb')).toThrow(/одной строкой/);
    expect(() => s.set('EMPTY', '  ')).toThrow(/пустое/);
    // written by another tool: seen without a restart
    fs.appendFileSync(file, 'MAIL_TOKEN="quoted"\n# a comment\n'); fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
    expect(s.names()).toEqual(['MAIL_TOKEN', 'OWN_BOT']); expect(s.get('MAIL_TOKEN')).toBe('quoted');
    expect(s.get('ONLY_IN_ENV', { ONLY_IN_ENV: 'env' })).toBe('env');
    expect(s.remove('OWN_BOT')).toBe(true); expect(s.remove('OWN_BOT')).toBe(false);
    expect(s.get('OWN_BOT', {})).toBeUndefined();
    expect(roleServers([{ name: 'mail', command: 'x', args: [], env: { T: '${MAIL_TOKEN}' }, tools: ['a'] }], (n) => s.get(n)).servers.mail!.env!.T).toBe('quoted');
  });

  it('lets the owner set and remove keys in the console, and never gives a value back', async () => {
    const c = makeTeam(); c.team.secrets = new Secrets(tmpFile());
    const app = createHttpApp(c.team, c.runtime); const token = ensureToken(c.team);
    const call = async (method: string, p: string, body?: unknown) => { const r = await app.request(`/api${p}`, { method, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, text: await r.text() }; };
    expect((await call('PUT', '/secrets/OWN_BOT', { value: 'very-secret-value' })).status).toBe(200);
    expect((await call('PUT', '/secrets/lower', { value: 'x' })).status).toBe(400);
    const list = await call('GET', '/secrets');
    expect(JSON.parse(list.text).names).toEqual(['OWN_BOT']);
    expect(list.text).not.toContain('very-secret-value');
    expect((await call('GET', '/state')).text).not.toContain('very-secret-value');
    expect(JSON.stringify(c.team.db.all('events'))).not.toContain('very-secret-value');
    expect(c.team.secret('OWN_BOT')).toBe('very-secret-value');
    expect((await call('DELETE', '/secrets/OWN_BOT')).status).toBe(200);
    expect((await call('DELETE', '/secrets/OWN_BOT')).status).toBe(404);
  });
});
