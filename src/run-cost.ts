import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * What agent turns cost: count, mean and median of the cost, the number of model turns and the tokens of finished
 * runs, per day, per role and per agent. Read from a database opened read-only; only aggregates leave it.
 */

/** One finished run, as read from `agent_runs`. Token fields are null where the run did not record them. */
export interface RunCostRow {
  startedAt: string; costUsd: number; turns: number; agentId: string; alias: string; role: string;
  inputTokens: number | null; outputTokens: number | null; cacheCreationTokens: number | null; cacheReadTokens: number | null;
}
export interface Stat { mean: number; median: number }
export interface RunCostGroup {
  key: string; runs: number; cost: Stat; turns: Stat;
  /** Runs that recorded tokens; the token stats are over those runs only, null when there are none. */
  withTokens: number;
  tokens: { input: Stat | null; output: Stat | null; cacheCreation: Stat | null; cacheRead: Stat | null };
}
export interface RunCostReport { total: RunCostGroup | null; byDay: RunCostGroup[]; byRole: RunCostGroup[]; byAgent: RunCostGroup[] }

const TOKEN_COLS = ['input_tokens', 'output_tokens', 'cache_creation_tokens', 'cache_read_tokens'] as const;

/** Opens a database file read-only, with `archive.db` next to it attached when it exists (a missing one is not created). */
export function openReadOnly(file: string): { db: DatabaseSync; archive: boolean } {
  if (!fs.existsSync(file)) throw new Error(`no database at ${file}`);
  const db = new DatabaseSync(file, { readOnly: true });
  const archiveFile = path.join(path.dirname(file), 'archive.db');
  let archive = false;
  // an attached database is opened with the flags of the main connection: read-only as well
  if (fs.existsSync(archiveFile)) { db.prepare('ATTACH DATABASE ? AS archive').run(archiveFile); archive = true; }
  return { db, archive };
}

/** The finished runs of the working table and, when attached, of the archive; since `days` before `now` when given. */
export function loadRuns(db: DatabaseSync, opts: { days?: number; now?: Date; archive?: boolean } = {}): RunCostRow[] {
  const attached = (db.prepare('PRAGMA database_list').all() as { name: string }[]).some((d) => d.name === 'archive');
  // the archive is read when it is attached, unless asked not to
  const schemas = ['main', ...(attached && opts.archive !== false ? ['archive'] : [])];
  // a database or an archive from before the token columns has none: those runs read as without tokens
  const branch = (schema: string) => {
    const have = new Set((db.prepare(`PRAGMA ${schema}.table_info(agent_runs)`).all() as { name: string }[]).map((c) => c.name));
    if (!have.size) return null;
    return `SELECT agent_id, status, started_at, cost_usd, turns, ${TOKEN_COLS.map((c) => (have.has(c) ? c : `NULL AS ${c}`)).join(', ')} FROM ${schema}.agent_runs`;
  };
  const union = schemas.map(branch).filter(Boolean).join(' UNION ALL ');
  if (!union) return [];
  const since = opts.days != null ? new Date((opts.now ?? new Date()).getTime() - opts.days * 86_400_000).toISOString() : null;
  const rows = db.prepare(`SELECT r.started_at, r.cost_usd, r.turns, r.agent_id, ${TOKEN_COLS.map((c) => `r.${c}`).join(', ')}, a.alias, ro.name role
    FROM (${union}) r JOIN main.agents a ON a.id = r.agent_id JOIN main.roles ro ON ro.id = a.role_id
    WHERE r.status = 'done'${since ? ' AND r.started_at >= ?' : ''} ORDER BY r.started_at`).all(...(since ? [since] : [])) as Record<string, unknown>[];
  const n = (v: unknown) => (v == null ? null : Number(v));
  return rows.map((r) => ({
    startedAt: String(r.started_at), costUsd: Number(r.cost_usd ?? 0), turns: Number(r.turns ?? 0), agentId: String(r.agent_id), alias: String(r.alias), role: String(r.role),
    inputTokens: n(r.input_tokens), outputTokens: n(r.output_tokens), cacheCreationTokens: n(r.cache_creation_tokens), cacheReadTokens: n(r.cache_read_tokens),
  }));
}

const stat = (xs: number[]): Stat | null => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b); const mid = Math.floor(s.length / 2);
  return { mean: s.reduce((a, b) => a + b, 0) / s.length, median: s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2 };
};
const present = (xs: (number | null)[]) => xs.filter((x): x is number => x !== null);

function group(key: string, rows: RunCostRow[]): RunCostGroup {
  return {
    key, runs: rows.length, cost: stat(rows.map((r) => r.costUsd))!, turns: stat(rows.map((r) => r.turns))!,
    withTokens: rows.filter((r) => r.inputTokens !== null || r.outputTokens !== null || r.cacheCreationTokens !== null || r.cacheReadTokens !== null).length,
    tokens: {
      input: stat(present(rows.map((r) => r.inputTokens))), output: stat(present(rows.map((r) => r.outputTokens))),
      cacheCreation: stat(present(rows.map((r) => r.cacheCreationTokens))), cacheRead: stat(present(rows.map((r) => r.cacheReadTokens))),
    },
  };
}

function groupBy(rows: RunCostRow[], by: (r: RunCostRow) => string, label: (rows: RunCostRow[], key: string) => string = (_, k) => k): RunCostGroup[] {
  const m = new Map<string, RunCostRow[]>();
  for (const r of rows) { const k = by(r); const list = m.get(k); if (list) list.push(r); else m.set(k, [r]); }
  return [...m.entries()].map(([k, rs]) => group(label(rs, k), rs)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** Pure: the runs grouped by UTC day of their start, by role and by agent (two agents of one alias stay apart). */
export function aggregateRunCost(rows: RunCostRow[]): RunCostReport {
  const aliases = new Map<string, Set<string>>();
  for (const r of rows) { const s = aliases.get(r.alias) ?? new Set(); s.add(r.agentId); aliases.set(r.alias, s); }
  return {
    total: rows.length ? group('all', rows) : null,
    byDay: groupBy(rows, (r) => r.startedAt.slice(0, 10)),
    byRole: groupBy(rows, (r) => r.role),
    byAgent: groupBy(rows, (r) => r.agentId, (rs) => (aliases.get(rs[0]!.alias)!.size > 1 ? `${rs[0]!.alias} (${rs[0]!.role}, ${rs[0]!.agentId})` : rs[0]!.alias)),
  };
}

const money = (x: number) => `$${x.toFixed(3)}`;
const num = (x: number) => (Number.isInteger(x) ? String(x) : x.toFixed(1));
const tok = (s: Stat | null) => (s ? `${Math.round(s.mean)} / ${Math.round(s.median)}` : '—');

/** The report as text tables: per section one row per group. Token columns are main-loop tokens, mean / median. */
export function formatRunCost(report: RunCostReport, sections: ('total' | 'day' | 'role' | 'agent')[] = ['total', 'day', 'role', 'agent']): string {
  const head = ['', 'runs', 'cost mean', 'cost median', 'turns mean', 'turns median', 'with tokens', 'cache write', 'cache read', 'input', 'output'];
  const line = (g: RunCostGroup) => [g.key, String(g.runs), money(g.cost.mean), money(g.cost.median), num(g.turns.mean), num(g.turns.median), String(g.withTokens), tok(g.tokens.cacheCreation), tok(g.tokens.cacheRead), tok(g.tokens.input), tok(g.tokens.output)];
  const table = (title: string, groups: RunCostGroup[]) => {
    const rows = [[title, ...head.slice(1)], ...groups.map(line)];
    const w = head.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
    return rows.map((r) => r.map((c, i) => (i ? c.padStart(w[i]!) : c.padEnd(w[i]!))).join('  ')).join('\n');
  };
  if (!report.total) return 'no finished runs';
  const out: string[] = [];
  if (sections.includes('total')) out.push(table('total', [report.total]));
  if (sections.includes('day')) out.push(table('day (UTC)', report.byDay));
  if (sections.includes('role')) out.push(table('role', report.byRole));
  if (sections.includes('agent')) out.push(table('agent', report.byAgent));
  out.push('token columns: main-loop tokens per run, mean / median over the runs that recorded them');
  return out.join('\n\n');
}
