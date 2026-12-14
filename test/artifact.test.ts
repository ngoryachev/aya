import { describe, expect, it } from 'vitest';
import { pageText, readArtifact, type Fetcher } from '../src/artifact.js';

const site = (pages: Record<string, { status?: number; body: string }>): { get: Fetcher; asked: string[] } => {
  const asked: string[] = [];
  return { asked, get: async (url) => { asked.push(url); const p = pages[url]; return { ok: !!p && (p.status ?? 200) < 400, status: p?.status ?? 404, text: async () => p?.body ?? '' }; } };
};

describe('a public claude.ai artifact', () => {
  it('is read by its link: the public page names the content host, and the content comes as text', async () => {
    const s = site({
      'https://claude.ai/artifact/AbC123_x': { body: '<!doctype html><html data-frame-uchost="0f0e-aa.frame.claudeusercontent.com"><body>app</body></html>' },
      'https://0f0e-aa.frame.claudeusercontent.com/_f/current/': { body: '<html><head><style>p{}</style><script>alert(1)</script></head><body><h1>Фикс</h1><p>Слать токен&nbsp;гостя &amp; не выкидывать</p><table><tr><td>a</td><td>b</td></tr></table></body></html>' },
    });
    const r = await readArtifact('https://claude.ai/artifact/AbC123_x', s.get);
    expect(r.text).toBe('Фикс\nСлать токен гостя & не выкидывать\na | b |');
    expect(r.truncated).toBe(false);
    expect(s.asked).toEqual(['https://claude.ai/artifact/AbC123_x', 'https://0f0e-aa.frame.claudeusercontent.com/_f/current/']);
  });

  it('is not read when it is private, and nothing but a claude.ai artifact link is fetched', async () => {
    const s = site({ 'https://claude.ai/artifact/Priv1': { body: '<html><body>Sign in</body></html>' } });
    await expect(readArtifact('https://claude.ai/artifact/Priv1', s.get)).rejects.toThrow('приватный');
    await expect(readArtifact('https://evil.example/artifact/x', s.get)).rejects.toThrow('не ссылка на артефакт');
    await expect(readArtifact('https://claude.ai/chat/123', s.get)).rejects.toThrow('не ссылка на артефакт');
    // a page that names some other host is not followed there
    const t = site({ 'https://claude.ai/artifact/Odd': { body: '<html data-frame-uchost="evil.example.com"></html>' } });
    await expect(readArtifact('https://claude.ai/artifact/Odd', t.get)).rejects.toThrow('приватный');
    expect(t.asked).toEqual(['https://claude.ai/artifact/Odd']);
  });

  it('keeps the text of a page and drops what is not seen', () => {
    expect(pageText('<div>a</div><noscript>x</noscript><div>b<br>c</div>')).toBe('a\nb\nc');
  });
});
