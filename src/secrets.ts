import fs from 'node:fs';
import path from 'node:path';
import { TeamError } from './team.js';

const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

/**
 * Keys the owner gives the service: tokens of project bots, secrets of role tool servers. One `NAME=value` file that
 * only the owner's user can read; the console writes into it and lists the names, a value never comes back out. The
 * file is read again when it changes, so a key written by hand or by another tool is picked up without a restart.
 * Agents never get the values: they are not put into the service's environment, only handed to what needs them.
 */
export class Secrets {
  private cache = new Map<string, string>(); private seen = -1;
  constructor(readonly file: string) {}

  /** A key by name; the service's environment is the fallback, so a key set the old way keeps working. */
  get(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined { return this.read().get(name) ?? env[name]; }
  names(): string[] { return [...this.read().keys()].sort(); }

  set(name: string, value: string) {
    if (!NAME.test(name)) throw new TeamError('имя ключа: латинские заглавные буквы, цифры и «_», начинается с буквы');
    const v = value.trim();
    if (!v) throw new TeamError('пустое значение');
    if (/[\r\n]/.test(v) || v.length > 8192) throw new TeamError('значение должно быть одной строкой до 8 КБ');
    const all = new Map(this.read()); all.set(name, v); this.write(all);
  }
  remove(name: string): boolean { const all = new Map(this.read()); const had = all.delete(name); if (had) this.write(all); return had; }

  private read(): Map<string, string> {
    let mtime: number;
    try { mtime = fs.statSync(this.file).mtimeMs; } catch { this.cache = new Map(); this.seen = -1; return this.cache; }
    if (mtime === this.seen) return this.cache;
    const out = new Map<string, string>();
    for (const line of fs.readFileSync(this.file, 'utf8').split('\n')) {
      const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim()); if (!m) continue;
      out.set(m[1]!, m[2]!.replace(/^(["'])(.*)\1$/, '$2'));
    }
    this.cache = out; this.seen = mtime;
    return out;
  }
  private write(all: Map<string, string>) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, [...all].map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.seen = -1;
  }
}
