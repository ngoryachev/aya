/**
 * Reading a public claude.ai artifact by its link, with no login: the public page names the host that serves the
 * artifact's content (data-frame-uchost), and that content is an ordinary page. A private artifact has no such
 * page for a stranger and is not read.
 */
export type Fetcher = (url: string) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

const LINK = /^https:\/\/claude\.ai\/(artifact|public\/artifacts)\/[A-Za-z0-9_-]+\/?(\?.*)?$/;
const MAX = 60_000;

/** The visible text of a page: no scripts, no styles, no tags, block ends as line breaks. */
export function pageText(html: string): string {
  let s = html.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  s = s.replace(/<br\s*\/?>|<\/(p|div|h[1-6]|li|tr|pre|section|article|header|footer|table|ul|ol|blockquote)>/gi, '\n');
  s = s.replace(/<\/(td|th)>/gi, ' | ');
  s = s.replace(/<[^>]+>/g, '');
  s = s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&');
  return s.split('\n').map((l) => l.replace(/[ \t]+/g, ' ').trim()).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export async function readArtifact(link: string, get: Fetcher = (u) => fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (aya)' }, signal: AbortSignal.timeout(30_000) })): Promise<{ text: string; truncated: boolean }> {
  const url = link.trim();
  if (!LINK.test(url)) throw new Error('это не ссылка на артефакт claude.ai (нужна вида https://claude.ai/artifact/…)');
  const page = await get(url);
  if (!page.ok) throw new Error(`claude.ai ответил ${page.status}: артефакт не найден или не публичный`);
  const host = /data-frame-uchost="([a-z0-9-]+\.frame\.claudeusercontent\.com)"/i.exec(await page.text())?.[1];
  if (!host) throw new Error('у артефакта нет публичной страницы: он приватный или ссылка неверна. Попроси автора открыть доступ по ссылке');
  const content = await get(`https://${host}/_f/current/`);
  if (!content.ok) throw new Error(`содержимое артефакта не открылось: ${content.status}`);
  const text = pageText(await content.text());
  return { text: text.slice(0, MAX), truncated: text.length > MAX };
}
