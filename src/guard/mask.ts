/**
 * What the check log keeps of a command is masked before it is written: the values of every key the agent's shell
 * could hold, and anything that looks like a credential.
 */

/** Values shorter than this are not substituted: a short value would mask ordinary words all over the log. */
const MIN_VALUE = 4;

/** What a credential looks like, whatever its length. Applied after the known values are substituted. */
const PATTERNS: [RegExp, string][] = [
  [/github_pat_[A-Za-z0-9_]+/g, '***'],
  [/gh[opsu]_[A-Za-z0-9]+/g, '***'],
  [/xox[abposr]-[A-Za-z0-9-]+/g, '***'],
  [/\b(bearer)\s+[^\s'"]+/gi, '$1 ***'],
  [/\b(basic)\s+[A-Za-z0-9+/=]+/gi, '$1 ***'],
  [/(password|passwd|token)=[^&\s'"]+/gi, '$1=***'],
  [/:\/\/[^/\s:@'"]+:[^/\s@'"]*@/g, '://***@'],
];

/** Masks the given values (longest first) and the credential patterns in a text. */
export function mask(text: string, values: readonly string[]): string {
  let out = text;
  const vs = [...new Set(values.filter((v) => v.length >= MIN_VALUE))].sort((a, b) => b.length - a.length);
  for (const v of vs) out = out.split(v).join('***');
  out = maskAuthorization(out);
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}

const SCHEMES = /^(bearer|basic|token|digest|negotiate|aws4-hmac-sha256)$/i;
const WORD_END = /[\s;&|<>()]/;

/** Where a quoted run that starts at `i` (just after its opening quote) ends: its closing quote, or the end of the text. */
function quotedEnd(t: string, i: number, q: string): number {
  for (; i < t.length; i++) { if (q === '"' && t[i] === '\\') { i++; continue; } if (t[i] === q) return i; }
  return t.length;
}
/** Where the shell word that starts at `i` ends: quotes and backslash escapes inside it keep it going. */
function wordEnd(t: string, i: number): number {
  while (i < t.length) {
    const c = t[i]!;
    if (c === '\\') { i += 2; continue; }
    if (c === "'" || c === '"') { i = quotedEnd(t, i + 1, c) + 1; continue; }
    if (WORD_END.test(c)) break;
    i++;
  }
  return Math.min(i, t.length);
}

/**
 * The value of every `Authorization:` header (`Proxy-Authorization:` too), read the way the shell quotes it: inside quotes
 * up to the closing quote (or to the end when it is never closed), whatever it holds; unquoted, the rest of the shell
 * word, or the next word, and one more after a known scheme (`Authorization: Bearer x`). The command after it stays readable.
 */
function maskAuthorization(t: string): string {
  const key = /authorization:/iy;
  let out = ''; let q = ''; let i = 0;
  while (i < t.length) {
    key.lastIndex = i;
    if (key.test(t)) {
      const from = key.lastIndex;
      out += `${t.slice(i, from)} ***`;
      if (q) { i = quotedEnd(t, from, q); continue; }   // the closing quote is copied by the loop
      let j = from; while (t[j] === ' ' || t[j] === '\t') j++;
      let end = wordEnd(t, j);
      if (end > j && SCHEMES.test(t.slice(j, end)) && (t[end] === ' ' || t[end] === '\t')) {
        let k = end; while (t[k] === ' ' || t[k] === '\t') k++;
        const next = wordEnd(t, k); if (next > k) end = next;
      }
      // what the flat scan cannot follow is masked generously, to the next quote or the end of the line: a quote earlier in
      // the same token (`"$(echo "Authorization: …")"`, eval's `\"Authorization: …\"`) may quote the value after all, and a
      // header at the start of a line is a heredoc's or a file's line
      const at = from - 'authorization:'.length;
      let b = at; while (b > 0 && !/\s/.test(t[b - 1]!)) b--;
      const lineStart = t.lastIndexOf('\n', at - 1);
      const eol = t.indexOf('\n', from) < 0 ? t.length : t.indexOf('\n', from);
      if (/['"]/.test(t.slice(b, at))) {
        const qi = t.slice(from, eol).search(/['"]/);
        let stop = qi < 0 ? eol : from + qi; if (t[stop - 1] === '\\') stop--;
        end = Math.max(end, stop);
      } else if (lineStart >= 0 && !t.slice(lineStart + 1, at).trim().replace(/[\w-]+$/, '')) end = Math.max(end, eol);
      i = end; continue;
    }
    const c = t[i]!;
    if (c === '\\' && q !== "'") { out += t.slice(i, i + 2); i += 2; continue; }
    if (!q && (c === "'" || c === '"')) q = c; else if (q && c === q) q = '';
    out += c; i++;
  }
  return out;
}

/** What `maskValues` needs of the team: the owner's keys and the projects whose shells get some of them. */
export interface MaskSource {
  secrets?: { names(): string[] } | null;
  secret(name: string): string | undefined;
  db?: { query<T>(sql: string): T[] };
}

/**
 * Every value an agent's shell may hold: its working copy's environment (all values, not a list of names), every key
 * of the owner, the keys a project gives its shells, and the code hosts' tokens of the service's environment.
 */
export function maskValues(o: { wsEnv?: Record<string, string> | null; team?: MaskSource | null; env?: NodeJS.ProcessEnv }): string[] {
  const env = o.env ?? process.env;
  const out: string[] = [];
  const add = (v: string | undefined | null) => { if (v) out.push(v); };
  for (const v of Object.values(o.wsEnv ?? {})) add(v);
  const team = o.team;
  if (team) {
    for (const n of team.secrets?.names() ?? []) add(team.secret(n));
    const shellKeys = team.db?.query<{ k: string | null }>('SELECT shell_keys k FROM projects').map((r) => r.k) ?? [];
    for (const keys of shellKeys) for (const n of (keys ?? '').split(',').map((x) => x.trim()).filter(Boolean)) add(team.secret(n));
  }
  add(env.GH_TOKEN);
  for (const [k, v] of Object.entries(env)) if (k.startsWith('BITBUCKET_')) add(v);
  return [...new Set(out)];
}
