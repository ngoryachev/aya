import { z } from 'zod';
import type { Db } from '../db.js';
import type { MemorySettings } from '../types.js';

/** The settings of memory compression: one set for every section, kept in `settings` under `memory.*` and read on use. */
export const MEMORY_DEFAULTS: MemorySettings = {
  mode: 'compressed', compressAt: '04:00', compressModel: '', tailMax: 20_000, bodyMaxProject: 20_000, bodyMaxAgent: 10_000,
  indexMax: 25, maxUsdPass: 3, maxUsdDay: 30,
};

/** The key of each setting in `settings`. */
export const MEMORY_KEYS: Record<keyof MemorySettings, string> = {
  mode: 'memory.mode', compressAt: 'memory.compress_at', compressModel: 'memory.compress_model', tailMax: 'memory.tail_max',
  bodyMaxProject: 'memory.body_max_project', bodyMaxAgent: 'memory.body_max_agent', indexMax: 'memory.index_max',
  maxUsdPass: 'memory.max_usd_pass', maxUsdDay: 'memory.max_usd_day',
};

const chars = z.number().int().min(1000).max(200_000);
/** What the owner may set; every field optional, a patch. */
export const memorySettingsSchema = z.object({
  mode: z.enum(['compressed', 'full']),
  compressAt: z.string().regex(/^\d{2}:\d{2}$/, 'время вида 04:00').refine((s) => Number(s.slice(0, 2)) < 24 && Number(s.slice(3)) < 60, 'время вида 04:00'),
  compressModel: z.string().trim().max(100),
  tailMax: chars, bodyMaxProject: chars, bodyMaxAgent: chars,
  indexMax: z.number().int().min(5).max(200),
  maxUsdPass: z.number().positive().max(1000), maxUsdDay: z.number().positive().max(10_000),
}).partial().strict();

/** The settings as they are now: a stored value that does not parse falls back to the default. */
export function memorySettings(db: Db): MemorySettings {
  const out = { ...MEMORY_DEFAULTS } as Record<keyof MemorySettings, unknown>;
  for (const [k, key] of Object.entries(MEMORY_KEYS) as [keyof MemorySettings, string][]) {
    const raw = db.setting(key); if (raw == null || raw === '') continue;
    const v = typeof MEMORY_DEFAULTS[k] === 'number' ? Number(raw) : raw;
    const ok = memorySettingsSchema.shape[k].safeParse(v);
    if (ok.success) out[k] = ok.data;
  }
  return out as unknown as MemorySettings;
}

/** Stores a patch of settings, checked first. */
export function setMemorySettings(db: Db, patch: unknown): MemorySettings {
  const p = memorySettingsSchema.parse(patch);
  for (const [k, v] of Object.entries(p) as [keyof MemorySettings, unknown][]) if (v !== undefined) db.setSetting(MEMORY_KEYS[k], String(v));
  return memorySettings(db);
}
