// What agent turns cost, from the aya database opened read-only: count, mean and median of cost, turns and tokens of
// finished runs per day, role and agent. Only aggregates are printed.
//   npx tsx scripts/run-cost.ts [--home ~/.aya | --db path] [--days N] [--only total,day,role,agent]
import os from 'node:os';
import path from 'node:path';
import { openReadOnly } from '../src/db.js';
import { aggregateRunCost, formatRunCost, loadRuns } from '../src/run-cost.js';

function arg(name: string): string | undefined { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; }

const file = arg('db') ?? path.join(arg('home') ?? process.env.AYA_HOME ?? path.join(os.homedir(), '.aya'), 'aya.db');
const days = Number(arg('days') ?? 7);
if (!Number.isFinite(days) || days <= 0) { console.error('--days must be a positive number'); process.exit(1); }
const only = (arg('only') ?? 'total,day,role,agent').split(',').map((s) => s.trim()) as ('total' | 'day' | 'role' | 'agent')[];

let db: ReturnType<typeof openReadOnly>['db'];
try { db = openReadOnly(file).db; } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); }
try {
  console.log(`finished agent runs of the last ${days} day(s)\n`);
  console.log(formatRunCost(aggregateRunCost(loadRuns(db, { days })), only));
} finally { db.close(); }
