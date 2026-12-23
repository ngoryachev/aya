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
  // a header value that runs to a closing quote (`-H "Proxy-Authorization: ApiKey x"`, `"A: 1, Authorization: x"`) is masked
  // whole, unless a shell operator comes first: then the header was not quoted and the rest is the command
  [/(authorization:)[^'"\n;&|<>]*(?=['"])/gi, '$1 ***'],
  // unquoted: a known scheme and the credential, which runs on over escaped spaces (`Authorization:\ Bearer\ x`)
  [/(authorization:)\s*(?:(?:bearer|basic|token|digest|negotiate|aws4-hmac-sha256)\s+)?(?:\\\s|[^\s'"])+/gi, '$1 ***'],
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
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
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
