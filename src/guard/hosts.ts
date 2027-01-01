import net from 'node:net';
import path from 'node:path';
import { newId, now } from '../db.js';
import { OWNER, SYSTEM, TeamError, type Team } from '../team.js';
import type { Decision } from '../types.js';
import { normalizeHost, type HostProvider, type ProdHost } from './classify.js';

/**
 * The hosts the guard knows, kept in the database and edited in the console: the prod hosts of each project (with
 * the project's folders and services there) and the listed outside hosts (global, or of one project). Hosts are
 * stored in their normal form (`normalizeHost`) and compared the same way: an exact match, no suffixes.
 */

export interface ProdHostRow { id: string; projectId: string; host: string; folders: string[]; services: string[]; createdAt: string }
export interface ListedHostRow { id: string; host: string; projectId: string | null; createdAt: string }

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;
const SERVICE = /^[A-Za-z0-9_.@-]+$/;

/** A host as given by the owner, in its normal form; 400 when it is not a host name, an IPv4 or an IPv6 address. */
export function validHost(raw: string): string {
  const t = raw.trim();
  // a host, not a URL: no scheme, path, user or query; a port, when given, is a number (it is dropped)
  const port = t.startsWith('[') ? t.slice(t.indexOf(']') + 1) : t.split(':').length === 2 ? t.slice(t.indexOf(':')) : '';
  if (/[/\s@?#]/.test(t) || (port && !/^:\d{1,5}$/.test(port))) throw new TeamError(`нужен хост без схемы, пути и пользователя: ${t || '(пусто)'}`);
  const h = normalizeHost(raw);
  const ok = h.includes(':') ? net.isIPv6(h) : net.isIPv4(h) || (HOSTNAME.test(h) && !/^\d+(\.\d+)*$/.test(h));
  if (!ok) throw new TeamError(`не похоже на хост: ${raw.trim() || '(пусто)'}`);
  return h;
}
/** Project folders: absolute, normalized paths, not the root; duplicates dropped. */
export function validFolders(list: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const f = raw.trim().replace(/(.)\/+$/, '$1');
    if (!f) continue;
    if (!path.posix.isAbsolute(f) || path.posix.normalize(f) !== f || f === '/') throw new TeamError(`папка проекта должна быть абсолютным путём без «..» и не корнем: ${raw}`);
    out.add(f);
  }
  return [...out];
}
/** Service names: letters, digits and `_ . @ -`, as systemd units and compose services are named. */
export function validServices(list: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const s = raw.trim();
    if (!s) continue;
    if (!SERVICE.test(s)) throw new TeamError(`имя сервиса: буквы, цифры и _ . @ - (${raw})`);
    out.add(s);
  }
  return [...out];
}

/** A provider over fixed lists, for tests and the demo. Prod hosts of other projects are given as `foreign`. */
export function staticHosts(o: { prod?: Record<string, Partial<ProdHost>>; listed?: readonly string[]; foreign?: readonly string[] } = {}): HostProvider {
  const prod = new Map(Object.entries(o.prod ?? {}).map(([h, p]) => [normalizeHost(h), { folders: p.folders ?? [], services: p.services ?? [] }]));
  const foreign = new Set((o.foreign ?? []).map(normalizeHost)); const listed = new Set((o.listed ?? []).map(normalizeHost));
  return {
    place: (host) => { const h = normalizeHost(host); return prod.has(h) ? 'prod' : foreign.has(h) ? null : listed.has(h) ? 'ext.listed' : null; },
    prod: (host) => prod.get(normalizeHost(host)) ?? null,
  };
}

export class GuardHosts {
  constructor(private team: Team) {}

  /**
   * What the hosts are to one project, read from the database at every question (an edit in the console counts from
   * the next command). A prod host of this project is `prod`; a prod host of another project is unknown here (null),
   * and that wins over the listed list; a host listed globally or for this project is `ext.listed`; anything else null.
   */
  provider(projectId: string): HostProvider {
    const { db } = this.team;
    const own = (h: string) => db.all<ProdHostRow>('guard_prod_hosts', 'host = ? AND project_id = ?', h, projectId)[0] ?? null;
    return {
      place: (host) => {
        const h = normalizeHost(host);
        const prods = db.query<{ p: string }>('SELECT project_id p FROM guard_prod_hosts WHERE host = ?', h);
        if (prods.some((r) => r.p === projectId)) return 'prod';
        if (prods.length) return null;
        return db.query('SELECT 1 FROM guard_listed_hosts WHERE host = ? AND (project_id IS NULL OR project_id = ?) LIMIT 1', h, projectId).length ? 'ext.listed' : null;
      },
      prod: (host) => { const r = own(normalizeHost(host)); return r ? { folders: r.folders ?? [], services: r.services ?? [] } : null; },
    };
  }

  prodHosts(projectId: string): ProdHostRow[] { return this.team.db.all<ProdHostRow>('guard_prod_hosts', 'project_id = ? ORDER BY host', projectId); }
  /** The listed hosts a project sees: the global ones and its own. */
  listedHosts(projectId: string | null): ListedHostRow[] {
    return projectId ? this.team.db.all<ListedHostRow>('guard_listed_hosts', 'project_id IS NULL OR project_id = ? ORDER BY project_id IS NOT NULL, host', projectId)
      : this.team.db.all<ListedHostRow>('guard_listed_hosts', 'project_id IS NULL ORDER BY host');
  }

  /** Adds a prod host to a project, or changes one (`id`). */
  setProdHost(input: { id?: string | null; projectId: string; host: string; folders?: readonly string[]; services?: readonly string[] }): ProdHostRow {
    const { db } = this.team;
    const p = this.team.project(input.projectId);
    const host = validHost(input.host); const folders = validFolders(input.folders ?? []); const services = validServices(input.services ?? []);
    const same = db.all<ProdHostRow>('guard_prod_hosts', 'project_id = ? AND host = ?', p.id, host)[0];
    if (same && same.id !== input.id) throw new TeamError(`хост ${host} уже есть в проекте`, 409);
    let row: ProdHostRow;
    if (input.id) {
      const old = db.get<ProdHostRow>('guard_prod_hosts', input.id);
      if (!old || old.projectId !== p.id) throw new TeamError('прод-хост не найден', 404);
      db.update('guard_prod_hosts', old.id, { host, folders, services });
      row = { ...old, host, folders, services };
    } else {
      row = { id: newId('ph'), projectId: p.id, host, folders, services, createdAt: now() };
      db.insert('guard_prod_hosts', row);
    }
    this.team.emit({ type: 'guard.hosts.changed', projectId: p.id, actor: OWNER, summary: `Прод-хост ${host} в проекте «${p.name}»: папки ${folders.join(', ') || 'нет'}; сервисы ${services.join(', ') || 'нет'}`, payload: { id: row.id, host, folders, services } });
    return row;
  }
  removeProdHost(id: string) {
    const old = this.team.db.get<ProdHostRow>('guard_prod_hosts', id);
    if (!old) throw new TeamError('прод-хост не найден', 404);
    this.team.db.run('DELETE FROM guard_prod_hosts WHERE id = ?', id);
    this.team.emit({ type: 'guard.hosts.changed', projectId: old.projectId, actor: OWNER, summary: `Прод-хост ${old.host} убран из проекта «${this.team.project(old.projectId).name}»`, payload: { id, host: old.host, removed: true } });
  }

  /**
   * An agent reached a host by ssh, scp or rsync that no project knows: the owner is asked once per project and host
   * whether it is a prod host of the project, with the folders a remote `cd` went to as the folders it would get. A
   * host that is prod in another project, or listed, is not asked about (it is known, only not here), nor one already
   * asked about in this project, whatever the answer was.
   */
  askAboutHosts(input: { projectId: string; agentId: string; taskId: string | null; hosts: { host: string; dirs: string[] }[]; command: string }): string[] {
    const { db } = this.team; const asked: string[] = [];
    for (const { host: raw, dirs } of input.hosts) {
      let host: string; try { host = validHost(raw); } catch { continue; }
      if (db.query('SELECT 1 FROM guard_prod_hosts WHERE host = ? LIMIT 1', host).length) continue;
      if (db.query('SELECT 1 FROM guard_listed_hosts WHERE host = ? AND (project_id IS NULL OR project_id = ?) LIMIT 1', host, input.projectId).length) continue;
      if (db.query("SELECT 1 FROM decisions WHERE project_id = ? AND source = 'guard_host' AND CASE WHEN json_valid(source_ref) THEN json_extract(source_ref, '$.host') END = ? LIMIT 1", input.projectId, host).length) continue;
      const folders = dirs.flatMap((d) => { try { return validFolders([d]); } catch { return []; } });
      const p = this.team.project(input.projectId); const who = this.team.agent(input.agentId).alias;
      const shown = input.command.length > 400 ? `${input.command.slice(0, 400)}…` : input.command;
      try {
        const d = this.team.decisions.propose({
          projectId: p.id, taskId: input.taskId, agentId: input.agentId,
          title: `Сервер ${host} — прод-сервер проекта «${p.name}»?`,
          context: `${who} работает на ${host} (ssh, scp или rsync), а в таблице серверов проекта его нет, поэтому связист не знает, что это за сервер, и любая команда на нём для него неизвестная. Команда: ${shown}`,
          options: [
            { key: 'prod', label: `Да, прод-сервер проекта${folders.length ? `, папки проекта: ${folders.join(', ')}` : ''}`, consequences: 'Чтение в папках проекта и в /var/log проходит, изменения и деплой на нём спрашивают. Другие папки можно указать в комментарии.' },
            { key: 'no', label: 'Нет, не заносить', consequences: 'Команды на этом сервере остаются неизвестными, больше не спрашиваю.' },
          ],
          recommendation: 'prod', rationale: 'Сервер, на котором работает команда проекта, чаще всего его прод-сервер.', klass: 'infra', reversible: true,
          importance: 'medium', confidence: 0.6, proposedPivotal: false, proposedDecider: { kind: 'owner' },
          source: 'guard_host', sourceRef: JSON.stringify({ host, folders }),
        });
        asked.push(d.id);
      } catch (e) {
        this.team.emit({ type: 'guard.hosts.ask_failed', projectId: p.id, actor: SYSTEM, summary: `Не удалось спросить про сервер ${host}: ${e instanceof Error ? e.message : String(e)}`, payload: { host } });
      }
    }
    return asked;
  }

  /** The owner said a host is a prod host of the project: its folders are those in his comment, or the ones asked about. */
  applyHostDecision(d: Decision) {
    let ref: { host?: unknown; folders?: unknown } = {};
    try { ref = JSON.parse(d.sourceRef ?? '{}') as typeof ref; } catch { /* no ref */ }
    if (typeof ref.host !== 'string') return;
    const given = (d.chosenComment ?? '').match(/(?<![\w.~-])\/[^\s,;«»"'`]+/g) ?? [];
    const folders = given.length ? given.map((f) => f.replace(/[.)]+$/, '')) : Array.isArray(ref.folders) ? ref.folders.filter((f): f is string => typeof f === 'string') : [];
    try { this.setProdHost({ projectId: d.projectId, host: ref.host, folders }); } catch (e) {
      this.team.emit({ type: 'guard.hosts.ask_failed', projectId: d.projectId, actor: SYSTEM, decisionId: d.id, summary: `Сервер ${ref.host} не занесён: ${e instanceof Error ? e.message : String(e)}`, payload: { host: ref.host } });
    }
  }

  /** A listed outside host: for every project (`projectId` null) or one. */
  addListed(input: { host: string; projectId?: string | null }): ListedHostRow {
    const { db } = this.team;
    const p = input.projectId ? this.team.project(input.projectId) : null;
    const host = validHost(input.host);
    if (db.query('SELECT 1 FROM guard_listed_hosts WHERE host = ? AND COALESCE(project_id, \'\') = ?', host, p?.id ?? '').length) throw new TeamError(`хост ${host} уже в списке`, 409);
    const row: ListedHostRow = { id: newId('lh'), host, projectId: p?.id ?? null, createdAt: now() };
    db.insert('guard_listed_hosts', row);
    this.team.emit({ type: 'guard.hosts.changed', projectId: p?.id ?? null, actor: OWNER, summary: `Внешний хост ${host} в списке ${p ? `проекта «${p.name}»` : 'для всех проектов'}`, payload: { id: row.id, host, projectId: row.projectId } });
    return row;
  }
  removeListed(id: string) {
    const old = this.team.db.get<ListedHostRow>('guard_listed_hosts', id);
    if (!old) throw new TeamError('хост не найден в списке', 404);
    this.team.db.run('DELETE FROM guard_listed_hosts WHERE id = ?', id);
    this.team.emit({ type: 'guard.hosts.changed', projectId: old.projectId, actor: OWNER, summary: `Внешний хост ${old.host} убран из списка${old.projectId ? ` проекта «${this.team.project(old.projectId).name}»` : ''}`, payload: { id, host: old.host, removed: true } });
  }
}
