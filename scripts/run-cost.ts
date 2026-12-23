// What agent turns cost, from the aya database opened read-only: count, mean and median of cost, turns and tokens of
// finished runs per day, role and agent. Only aggregates are printed.
//   npx tsx scripts/run-cost.ts [--home ~/.aya | --db path] [--days N] [--only total,kind,day,role,agent]
// Cost is per turn: the SDK reports a resumed session's running total, the report subtracts what the session cost before.
import os from 'node:os';
import path from 'node:path';
import { openReadOnly } from '../src/db.js';
import { aggregateRunCost, formatRunCost, loadRuns, SECTIONS, type Section } from '../src/run-cost.js';

function arg(name: string): string | undefined { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; }

const file = arg('db') ?? path.join(arg('home') ?? process.env.AYA_HOME ?? path.join(os.homedir(), '.aya'), 'aya.db');
const days = Number(arg('days') ?? 7);
if (!Number.isFinite(days) || days <= 0) { console.error('--days must be a positive number'); process.exit(1); }
const only = (arg('only') ?? SECTIONS.join(',')).split(',').map((s) => s.trim());
const unknown = only.filter((s) => !(SECTIONS as readonly string[]).includes(s));
if (unknown.length) { console.error(`--only: unknown section ${unknown.join(', ')}; known: ${SECTIONS.join(', ')}`); process.exit(1); }

let db: ReturnType<typeof openReadOnly>['db'];
try { db = openReadOnly(file).db; } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
try {
  console.log(`finished agent runs of the last ${days} UTC day(s), today included\n`);
  console.log(formatRunCost(aggregateRunCost(loadRuns(db, { days })), only as Section[]));
} finally { db.close(); }
