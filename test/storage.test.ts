import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { Db, PREVIEW, SCHEMA_STEPS } from '../src/db.js';
import { Team } from '../src/team.js';
import { Runtime } from '../src/runtime.js';
import { callTool, TOOLS } from '../src/tools.js';
import { ensureBasics, createProject } from '../src/seed.js';
import { createHttpApp, ensureToken } from '../src/http.js';
import { ARCHIVE_POLICY, runArchive } from '../src/archive.js';
import { consoleApi } from '../src/console-api.js';
import { finalVerdict } from '../src/guard/hook.js';
import { FakeExecutor, ScriptRunner, makeTeam } from './fakes.js';

const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'aya-storage-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const BIG = Array.from({ length: 6000 }, (_, i) => `строка ${String(i).padStart(4, '0')}`).join('\n').slice(0, 60_000);
/** The migration of read results, and the schema just before it. */
const CONSOLE = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE read_bodies'));

/** A database of the version before read results moved out, with a project, an agent and a 60k-character read. */
function oldDatabase(dir: string, extra = '') {
  const file = path.join(dir, 'aya.db');
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
  SCHEMA_STEPS.slice(0, CONSOLE).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
  raw.exec(extra);
  const at = new Date().toISOString();
  raw.prepare("INSERT INTO projects (id, name, policy, created_at) VALUES ('p1', 'Старый', '{\"denyPatterns\":[],\"maxChars\":4000,\"allowCode\":true}', ?)").run(at);
  raw.prepare("INSERT INTO messages (id, project_id, direction, channel, agent_id, kind, thread_id, draft_text, final_text, status, created_at) VALUES ('m_req', 'p1', 'out', 'slack', 'a1', 'read', 'm_req', 'прочитай канал', 'прочитай канал', 'sent', ?)").run(at);
  raw.prepare("INSERT INTO messages (id, project_id, direction, channel, agent_id, kind, thread_id, draft_text, final_text, status, created_at) VALUES ('m_big', 'p1', 'in', 'slack', 'a1', 'read', 'm_req', ?, ?, 'received', ?)").run(BIG, BIG, at);
  raw.prepare("INSERT INTO messages (id, project_id, direction, channel, agent_id, kind, thread_id, draft_text, final_text, status, created_at) VALUES ('m_small', 'p1', 'in', 'slack', 'a1', 'read', 'm_req', 'коротко', 'коротко', 'received', ?)").run(at);
  raw.prepare("INSERT INTO messages (id, project_id, direction, channel, agent_id, kind, draft_text, final_text, status, created_at) VALUES ('m_q', 'p1', 'out', 'mock', 'a1', 'question', ?, NULL, 'pending_approval', ?)").run('x'.repeat(5000), at);
  raw.close();
  return file;
}

describe('storage', () => {
  it('moves the whole text of a read out of messages, keeps a copy of the old database, and the agent still reads all of it', async () => {
    const dir = tmp(); const file = oldDatabase(dir);
    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: SCHEMA_STEPS.length - CONSOLE, backup: `${file}.before-console`, vacuumed: true });
    // the copy is the database as it was: the old schema and the whole text in the message
    const copy = new DatabaseSync(`${file}.before-console`, { readOnly: true });
    expect((copy.prepare('SELECT MAX(v) v FROM schema_version').get() as { v: number }).v).toBe(CONSOLE);
    expect((copy.prepare("SELECT length(draft_text) n FROM messages WHERE id = 'm_big'").get() as { n: number }).n).toBe(60_000);
    copy.close();
    const row = db.query<{ d: number; f: number; t: number }>("SELECT length(draft_text) d, length(final_text) f, truncated t FROM messages WHERE id = 'm_big'")[0]!;
    expect(row).toEqual({ d: PREVIEW, f: PREVIEW, t: 1 });
    expect(db.query<{ n: number }>("SELECT length(text) n FROM read_bodies WHERE message_id = 'm_big'")[0]!.n).toBe(60_000);
    // a short read and an outgoing draft stay as they were
    expect(db.query("SELECT truncated FROM messages WHERE id IN ('m_small', 'm_q') AND truncated = 0").length).toBe(2);
    expect(db.query<{ n: number }>("SELECT length(draft_text) n FROM messages WHERE id = 'm_q'")[0]!.n).toBe(5000);
    expect(db.query('SELECT message_id FROM read_bodies').length).toBe(1);

    const team = new Team({ db, executors: { fake: new FakeExecutor() } }); ensureBasics(team);
    expect(team.gateway.readText('m_big')).toBe(BIG);
    expect(team.gateway.readText('m_small')).toBe('коротко');
    // the agent woken with the result of an approved read gets all of it
    const p = createProject(team, { name: 'Новый', goal: 'цель', executor: 'fake', start: false });
    const pm = team.pm(p.id)!;
    const runtime = new Runtime(team, new ScriptRunner());
    const prompt = runtime.wakePrompt({ id: 'w1', agentId: pm.id, reason: 'read_result', payload: { messageId: 'm_big', requestId: 'm_req' }, status: 'queued', error: null, createdAt: '', startedAt: null, endedAt: null });
    expect(prompt).toContain(BIG);
    // /api/state keeps its shape: the beginning, the mark of how long the whole is, no new field
    const app = createHttpApp(team, runtime); const token = ensureToken(team);
    const state = await (await app.request('/api/state?project=p1', { headers: { authorization: `Bearer ${token}` } })).json() as any;
    const big = state.messages.find((m: any) => m.id === 'm_big');
    expect(big.finalText).toBe(`${BIG.slice(0, 4000)}\n\n[в консоли показано начало: 4000 из 60000 знаков]`);
    expect(big).not.toHaveProperty('truncated');
    db.close();

    // opening it again changes nothing: no second migration, the copy is not taken again
    const before = fs.statSync(`${file}.before-console`).mtimeMs;
    const again = new Db(file);
    expect(again.opened).toEqual({ migrated: 0, backup: null, vacuumed: false });
    expect(again.query('SELECT message_id FROM read_bodies').length).toBe(1);
    expect(fs.statSync(`${file}.before-console`).mtimeMs).toBe(before);
    again.close();
  });

  it('gives the agent the whole text of a read done right away', async () => {
    const c = makeTeam(); const p = createProject(c.team, { name: 'Чтение', goal: 'цель', executor: 'fake', start: false });
    c.team.gateway.reader = { read: async () => ({ text: BIG, calls: [{ tool: 'slack_read', input: {}, isError: false }] }) } as any;
    const pm = c.team.pm(p.id)!;
    const tool = TOOLS.find((t) => t.name === 'outside_read')!;
    const r = await callTool(tool, { team: c.team, agent: pm }, { request: 'прочитай канал', reason: 'нужно для задачи' });
    expect(r.isError).toBe(false); expect(r.text).toContain(BIG);
    const m = c.db.one<{ id: string; draftText: string; truncated: boolean }>('messages', "kind = 'read' AND direction = 'in'")!;
    expect(m.draftText.length).toBe(PREVIEW); expect(m.truncated).toBe(true);
    // a character outside the basic plane at the cut is kept whole, counted as the migration counts: by characters
    const emoji = `${'а'.repeat(PREVIEW - 1)}😀😀${'б'.repeat(10)}`;
    c.team.gateway.reader = { read: async () => ({ text: emoji, calls: [] }) } as any;
    const r2 = await callTool(tool, { team: c.team, agent: pm }, { request: 'прочитай ещё', reason: 'нужно для задачи' });
    expect(r2.text).toContain(emoji);
    const e = c.db.one<{ draftText: string }>('messages', "kind = 'read' AND direction = 'in' AND draft_text LIKE 'аа%'")!;
    expect([...e.draftText].length).toBe(PREVIEW); expect(e.draftText.endsWith('😀')).toBe(true);
    expect(c.db.query<{ n: number }>("SELECT length(draft_text) n FROM messages WHERE draft_text LIKE 'аа%'")[0]!.n).toBe(PREVIEW);
  });

  it('leaves the database as it was when the migration fails', () => {
    const dir = tmp(); const file = oldDatabase(dir, 'CREATE TABLE read_bodies (something TEXT);');
    expect(() => new Db(file)).toThrow();
    const raw = new DatabaseSync(file);
    expect((raw.prepare('SELECT MAX(v) v FROM schema_version').get() as { v: number }).v).toBe(CONSOLE);
    expect((raw.prepare("SELECT length(draft_text) n FROM messages WHERE id = 'm_big'").get() as { n: number }).n).toBe(60_000);
    expect(raw.prepare("SELECT name FROM pragma_table_info('messages') WHERE name = 'truncated'").all()).toEqual([]);
    raw.close();
  });

  it('gives messages a column for the Telegram message they answer, keeping the messages there are', () => {
    const dir = tmp(); const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const before = SCHEMA_STEPS.findIndex((m) => m.includes('reply_to_external'));
    SCHEMA_STEPS.slice(0, before).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    expect(raw.prepare("SELECT name FROM pragma_table_info('messages') WHERE name = 'reply_to_external'").all()).toEqual([]);
    const at = new Date().toISOString();
    raw.prepare("INSERT INTO messages (id, project_id, direction, channel, agent_id, kind, thread_id, draft_text, final_text, status, created_at) VALUES ('m_old', 'p1', 'out', 'telegram', 'a1', 'question', '555', 'Привет', NULL, 'pending_approval', ?)").run(at);
    raw.close();
    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: SCHEMA_STEPS.length - before });
    expect(db.query("SELECT name FROM pragma_table_info('messages') WHERE name = 'reply_to_external'")).toHaveLength(1);
    expect(db.get<any>('messages', 'm_old')).toMatchObject({ draftText: 'Привет', threadId: '555', status: 'pending_approval', replyToExternal: null });
    db.update('messages', 'm_old', { replyToExternal: '1001' });
    expect(db.get<any>('messages', 'm_old').replyToExternal).toBe('1001');
    db.close();
  });

  it('the guard\'s class table: the starting values on a fresh database and on one upgraded with log rows', () => {
    const levelsOf = (db: Db) => db.query<{ klass: string; role: string; level: number }>('SELECT klass, role, level FROM guard_levels ORDER BY klass, role');
    const fresh = new Db(':memory:');
    expect(fresh.query('SELECT COUNT(*) n FROM guard_classes WHERE allow_always = 0')).toEqual([{ n: 15 }]);
    expect(fresh.query('SELECT COUNT(*) n FROM guard_levels')).toEqual([{ n: 75 }]);
    const lv = (k: string) => ['pm', 'techlead', 'developer', 'architect', 'tester'].map((r) => levelsOf(fresh).find((x) => x.klass === k && x.role === r)!.level);
    expect(lv('repo.write')).toEqual([1, 2, 2, 1, 1]); expect(lv('prod.read')).toEqual([1, 3, 3, 2, 2]); expect(lv('ext.send')).toEqual([1, 2, 2, 1, 1]);
    expect(lv('repo.read')).toEqual([3, 3, 3, 3, 3]); expect(lv('ext.read')).toEqual([3, 3, 3, 3, 3]); expect(lv('local')).toEqual([3, 3, 3, 3, 3]);
    for (const k of ['repo.write.bulk', 'prod.change', 'ext.read.other', 'unknown', 'local.irreversible', 'repo.delete', 'repo.deploy', 'prod.irreversible', 'ext.irreversible']) expect(lv(k), k).toEqual([1, 1, 1, 1, 1]);
    expect(fresh.query('SELECT host FROM guard_listed_hosts WHERE project_id IS NULL ORDER BY id').map((r: any) => r.host)).toEqual(['api.github.com', 'raw.githubusercontent.com', 'api.bitbucket.org', 'localhost', '127.0.0.1', '::1']);
    expect(fresh.query('SELECT COUNT(*) n FROM guard_prod_hosts')).toEqual([{ n: 0 }]);

    const dir = tmp(); const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const before = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE guard_classes'));
    SCHEMA_STEPS.slice(0, before).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    raw.prepare("INSERT INTO guard_checks (id, at, command, class, mode, agent_id, role, project_id, parser_version, classes_version) VALUES ('gc_old', ?, 'npm test', 'local', 'current', 'a1', 'developer', 'p1', 'v', 1)").run(new Date().toISOString());
    raw.close();
    const db = new Db(file);
    expect(levelsOf(db)).toEqual(levelsOf(fresh));
    // a row from before keeps its values: no level, not in the sample, nobody looked
    expect(db.get<any>('guard_checks', 'gc_old')).toMatchObject({ command: 'npm test', level: null, sample: false, reviewedBy: null, reviewedAt: null });
    expect(db.columns('guard_checks', 'archive')).toEqual(expect.arrayContaining(['level', 'sample', 'reviewed_by', 'reviewed_at']));
    expect(db.columns('guard_checks')).not.toContain('review');
    db.close();
  });

  it('an archive made before the class table gets its columns, and the archive keeps them', async () => {
    const dir = tmp(); const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const before = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE guard_classes'));
    SCHEMA_STEPS.slice(0, before).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    raw.close();
    // the archive of that version: guard_checks without the new columns
    const arch = new DatabaseSync(path.join(dir, 'archive.db'));
    arch.exec("CREATE TABLE guard_checks (id TEXT PRIMARY KEY, at TEXT NOT NULL, tool_use_id TEXT, command TEXT NOT NULL, class TEXT NOT NULL, parts TEXT NOT NULL DEFAULT '[]', source TEXT NOT NULL DEFAULT 'parser', decision TEXT NOT NULL DEFAULT 'shadow', mode TEXT NOT NULL, agent_id TEXT NOT NULL, role TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT, why TEXT, parser_version TEXT NOT NULL, classes_version INTEGER NOT NULL)");
    arch.close();
    const db = new Db(file);
    expect(db.columns('guard_checks', 'archive')).toEqual(expect.arrayContaining(['level', 'sample', 'reviewed_by', 'reviewed_at']));
    const NOW = Date.now();
    const old = new Date(NOW - 31 * 86_400_000).toISOString();
    db.insert('guard_checks', { id: 'gc_a', at: old, toolUseId: null, command: 'gh pr view 1', class: 'repo.read', parts: [], source: 'parser', decision: 'shadow', mode: 'table', agentId: 'a1', role: 'developer', projectId: 'p1', taskId: null, why: null, parserVersion: 'v', classesVersion: 1, level: 3, sample: true, reviewedBy: 'owner', reviewedAt: old });
    db.insert('guard_checks', { id: 'gc_b', at: old, toolUseId: null, command: 'git fetch origin', class: 'repo.write', parts: [], source: 'parser', decision: 'shadow', mode: 'table', agentId: 'a1', role: 'developer', projectId: 'p1', taskId: null, why: null, parserVersion: 'v', classesVersion: 1, level: 2, sample: false });
    expect((await runArchive(db, NOW)).guardChecks).toBe(2);
    expect(db.query('SELECT id, level, sample, reviewed_by, reviewed_at FROM archive.guard_checks ORDER BY id')).toEqual([
      { id: 'gc_a', level: 3, sample: 1, reviewed_by: 'owner', reviewed_at: old }, { id: 'gc_b', level: 2, sample: 0, reviewed_by: null, reviewed_at: null }]);
    db.close();
  });

  it('does not migrate when the copy cannot be taken', () => {
    const dir = tmp(); const file = oldDatabase(dir);
    fs.mkdirSync(`${file}.before-console`);   // something that is not a file stands where the copy goes
    expect(() => new Db(file)).toThrow(/копию базы.*база не изменена/);
    const raw = new DatabaseSync(file);
    expect((raw.prepare('SELECT MAX(v) v FROM schema_version').get() as { v: number }).v).toBe(CONSOLE);
    raw.close();
  });

  it('archives only what the policy lets go, keeps every metric, and the log reads the archive', async () => {
    const c = makeTeam(); const { team, db, runtime } = c;
    const p = createProject(team, { name: 'Архив', goal: 'цель', executor: 'fake', start: false });
    const pm = team.pm(p.id)!; const lead = team.lead(p.id)!;
    team.ownerNote(pm.id, 'Старое поручение'); team.wake(lead.id, 'owner_change', { what: 'настройки' }); await runtime.settle();
    const open = team.createTask({ projectId: p.id, title: 'Открытая' }, { kind: 'agent', id: pm.id });
    const closed = team.createTask({ projectId: p.id, title: 'Закрытая' }, { kind: 'agent', id: pm.id }); team.setTaskStatus(closed.id, 'done', { kind: 'agent', id: pm.id });
    const NOW = Date.now(); const days = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
    const ev = (type: string, ageDays: number, actor = 'agent', taskId: string | null = null) => { const e = team.emit({ type, projectId: p.id, actor: { kind: actor as 'agent', id: pm.id }, taskId, summary: type }); db.run('UPDATE events SET ts = ? WHERE id = ?', days(ageDays), e.id); return e.id; };
    const ids = {
      chattyOld: ev('agent.tool', 31), chattyNew: ev('agent.tool', 29), runOld: ev('agent.run_finished', 40), actionOld: ev('agent.action', 45),
      otherOld: ev('task.updated', 181), otherMid: ev('task.updated', 100), ownerOld: ev('intervention.note', 400, 'owner'),
      reportOpen: ev('agent.report', 400), reportDone: ev('agent.report', 400), openTask: ev('agent.tool', 60, 'agent', open.id), closedTask: ev('agent.tool', 60, 'agent', closed.id),
    };
    team.settleReport(ids.reportDone, { kind: 'owner' });
    const late = ev('agent.tool', 50);
    db.setSetting('learn.cursor', String(late - 1));   // the learner has read everything before this one
    // turns and wakeups: the owner's assignment and the turn that answered it stay
    db.run('UPDATE wakeups SET created_at = ?, started_at = ?', days(100), days(100)); db.run('UPDATE agent_runs SET started_at = ?', days(100));
    const assignmentRun = db.query<{ id: string }>("SELECT r.id FROM agent_runs r JOIN wakeups w ON w.agent_id = r.agent_id WHERE w.reason = 'owner_note'")[0]!.id;
    // a read whose whole text is old
    team.gateway.reader = { read: async () => ({ text: BIG, calls: [] }) } as any;
    const read = await team.gateway.submitRead({ agentId: pm.id, request: 'прочитай', reason: 'нужно' });
    db.run('UPDATE messages SET created_at = ? WHERE id = ?', days(31), read.result!.id);

    const api = consoleApi(team, runtime);
    const before = { metrics: api.metrics(p.id), spent: api.agentsOf(p.id).map((a) => a.costUsd), assignments: api.assignmentsOf(team.agents(p.id)) };
    const runsBefore = db.query<{ n: number }>('SELECT COUNT(*) n FROM agent_runs')[0]!.n;
    const revs = db.rev(['agent_runs', 'wakeups', 'events', 'read_bodies']);
    const r = await runArchive(db, NOW, 3);
    // the move is a write of the working tables: answers built from them get new ETags
    expect(db.rev(['agent_runs', 'wakeups', 'events', 'read_bodies'])).toBeGreaterThan(revs);
    const inMain = (id: number) => db.query('SELECT 1 FROM main.events WHERE id = ?', id).length === 1;
    const inArchive = (id: number) => db.query('SELECT 1 FROM archive.events WHERE id = ?', id).length === 1;
    for (const k of ['chattyOld', 'runOld', 'actionOld', 'otherOld', 'reportDone', 'closedTask'] as const) { expect(inArchive(ids[k]), k).toBe(true); expect(inMain(ids[k]), k).toBe(false); }
    for (const k of ['chattyNew', 'otherMid', 'ownerOld', 'reportOpen', 'openTask'] as const) { expect(inMain(ids[k]), k).toBe(true); expect(inArchive(ids[k]), k).toBe(false); }
    expect(inMain(late)).toBe(true);   // after the learner's cursor
    expect(r.events).toBe(6);
    // every turn but the one that answered the owner, every wakeup but his
    expect(db.query("SELECT 1 FROM main.wakeups WHERE reason = 'owner_note'").length).toBe(1);
    expect(db.query('SELECT id FROM main.agent_runs').map((x: any) => x.id)).toContain(assignmentRun);
    expect(db.query<{ n: number }>('SELECT COUNT(*) n FROM main.agent_runs')[0]!.n + db.query<{ n: number }>('SELECT COUNT(*) n FROM archive.agent_runs')[0]!.n).toBe(runsBefore);
    expect(r.agentRuns).toBeGreaterThan(0); expect(r.wakeups).toBeGreaterThan(0);
    // the old read keeps its beginning; its whole text is read from the archive
    expect(r.readBodies).toBe(1);
    expect(db.query('SELECT 1 FROM main.read_bodies').length).toBe(0);
    expect(team.gateway.readText(read.result!.id)).toBe(BIG);
    expect(team.gateway.message(read.result!.id).draftText.length).toBe(PREVIEW);
    // nothing the owner sees as a number moved with them
    expect(api.metrics(p.id)).toEqual(before.metrics);
    expect(api.agentsOf(p.id).map((a) => a.costUsd)).toEqual(before.spent);
    expect(api.assignmentsOf(team.agents(p.id))).toEqual(before.assignments);
    // the log: the working part by default, the archive with archive=1
    const app = createHttpApp(team, runtime); const token = ensureToken(team);
    const hist = async (q: string) => ((await (await app.request(`/api/events/history?project=${p.id}&limit=2000${q}`, { headers: { authorization: `Bearer ${token}` } })).json()) as any).events.map((e: any) => e.id) as number[];
    expect(await hist('')).not.toContain(ids.chattyOld);
    const withArchive = await hist('&archive=1');
    expect(withArchive).toContain(ids.chattyOld); expect(withArchive).toContain(ids.ownerOld);
    expect(withArchive).toEqual([...withArchive].sort((a, b) => a - b));
    const older = await hist(`&archive=1&before=${ids.otherMid}`);
    expect(older.every((id) => id < ids.otherMid)).toBe(true); expect(older).toContain(ids.chattyOld);
    // a second run has nothing more to move
    const again = await runArchive(db, NOW);
    expect([again.events, again.agentRuns, again.wakeups, again.readBodies]).toEqual([0, 0, 0, 0]);
    expect(ARCHIVE_POLICY).toEqual({ chattyDays: 30, eventDays: 180, runDays: 90, bodyDays: 30, guardDays: 30, memoryVersionDays: 90, memoryVersionKeep: 10, memoryChangeDays: 180 });
  });

  it('moves a guard check older than the policy to the archive and keeps a fresh one', async () => {
    const { db } = makeTeam();
    const NOW = Date.now(); const days = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
    const row = (id: string, at: string) => ({ id, at, toolUseId: null, command: 'npm test', class: 'local', parts: [], source: 'parser', decision: 'shadow', mode: 'current', agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, why: null, parserVersion: 'v', classesVersion: 1 });
    db.insert('guard_checks', row('gc_old', days(31)));
    db.insert('guard_checks', row('gc_new', days(29)));
    const r = await runArchive(db, NOW);
    expect(r.guardChecks).toBe(1);
    expect(db.query('SELECT id FROM main.guard_checks')).toEqual([{ id: 'gc_new' }]);
    expect(db.query('SELECT id, command FROM archive.guard_checks')).toEqual([{ id: 'gc_old', command: 'npm test' }]);
  });

  it('moves a model row together with its parser row, by the parser row\'s time, even across portions', async () => {
    const { db } = makeTeam();
    const NOW = Date.now(); const ago = (ms: number) => new Date(NOW - ms).toISOString();
    const DAY = 86_400_000;
    const row = (id: string, at: string, checkId: string | null = null) => ({ id, at, toolUseId: null, command: '$DEMO_CMD arg', class: 'unknown', parts: [], source: checkId ? 'model' : 'parser', checkId, decision: 'shadow', mode: 'current', agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, why: null, parserVersion: 'v', classesVersion: 1 });
    // a pair across the 30-day boundary: the parser row just older, its model row just younger
    db.insert('guard_checks', row('gc_p_old', ago(30 * DAY + 1000)));
    db.insert('guard_checks', row('gc_a_model', ago(30 * DAY - 1000), 'gc_p_old'));
    // a fresh parser row with a model row whose own time is (artificially) old: neither moves
    db.insert('guard_checks', row('gc_p_new', ago(29 * DAY)));
    db.insert('guard_checks', row('gc_0_model', ago(40 * DAY), 'gc_p_new'));
    // a model row whose parser row is already in the archive follows it
    db.run("INSERT INTO archive.guard_checks (id, at, command, class, mode, agent_id, role, project_id, parser_version, classes_version) VALUES ('gc_p_gone', ?, 'x', 'unknown', 'current', 'a', 'r', 'p', 'v', 1)", ago(60 * DAY));
    db.insert('guard_checks', row('gc_z_model', ago(29 * DAY), 'gc_p_gone'));
    // after every transaction of the move no pair lies in two databases (but the one split on purpose above, until it moves)
    const split = () => db.query<{ id: string }>("SELECT m.id FROM archive.guard_checks m JOIN main.guard_checks p ON p.id = m.check_id UNION ALL SELECT m.id FROM main.guard_checks m JOIN archive.guard_checks p ON p.id = m.check_id").filter((x) => x.id !== 'gc_z_model');
    const tx = db.tx.bind(db); let txs = 0;
    db.tx = ((fn: () => unknown) => { const out = tx(fn); txs++; expect(split()).toEqual([]); return out; }) as typeof db.tx;
    const r = await runArchive(db, NOW, 1);
    expect(txs).toBeGreaterThan(1);
    expect(r.guardChecks).toBe(3);
    expect(db.query('SELECT id FROM main.guard_checks ORDER BY id')).toEqual([{ id: 'gc_0_model' }, { id: 'gc_p_new' }]);
    expect(db.query('SELECT id, check_id FROM archive.guard_checks ORDER BY id')).toEqual([
      { id: 'gc_a_model', check_id: 'gc_p_old' }, { id: 'gc_p_gone', check_id: null }, { id: 'gc_p_old', check_id: null }, { id: 'gc_z_model', check_id: 'gc_p_gone' },
    ]);
    expect(finalVerdict(db, 'gc_p_old')).toMatchObject({ id: 'gc_a_model', source: 'model', checkId: 'gc_p_old' });
    expect(finalVerdict(db, 'gc_p_new')).toMatchObject({ id: 'gc_0_model' });
  });

  it('the final verdict is the model row even when a pair lies in two databases', () => {
    const { db } = makeTeam();
    const row = (id: string, checkId: string | null, cls: string) => ({ id, at: new Date().toISOString(), toolUseId: null, command: '$DEMO_CMD arg', class: cls, parts: [], source: checkId ? 'model' : 'parser', checkId, decision: 'shadow', mode: 'current', agentId: 'a_demo', role: 'developer', projectId: 'p_demo', taskId: null, why: null, parserVersion: 'v', classesVersion: 1 });
    db.insert('guard_checks', row('gc_parser', null, 'unknown'));
    const cols = db.columns('guard_checks').join(', ');
    db.insert('guard_checks', row('gc_model', 'gc_parser', 'repo.delete'));
    db.run(`INSERT INTO archive.guard_checks (${cols}) SELECT ${cols} FROM main.guard_checks WHERE id = 'gc_model'`);
    db.run("DELETE FROM main.guard_checks WHERE id = 'gc_model'");
    expect(finalVerdict(db, 'gc_parser')).toMatchObject({ id: 'gc_model', class: 'repo.delete' });
    // and the other way round
    db.run(`INSERT INTO archive.guard_checks (${cols}) SELECT ${cols} FROM main.guard_checks WHERE id = 'gc_parser'`);
    db.run("DELETE FROM main.guard_checks WHERE id = 'gc_parser'");
    db.run(`INSERT INTO main.guard_checks (${cols}) SELECT ${cols} FROM archive.guard_checks WHERE id = 'gc_model'`);
    db.run("DELETE FROM archive.guard_checks WHERE id = 'gc_model'");
    expect(finalVerdict(db, 'gc_parser')).toMatchObject({ id: 'gc_model', class: 'repo.delete' });
  });

  it('adds the model cache and the check id to a database of the previous version, and to its archive', () => {
    const dir = tmp(); const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const before = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE guard_model_cache'));
    // part 3's class table comes after it: the merged migrations keep their order
    expect(SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE guard_classes'))).toBeGreaterThan(before);
    // then compressed memory, and the owner's pauses last of all
    expect(SCHEMA_STEPS.findIndex((x) => x.includes('CREATE TABLE memory_sections'))).toBe(SCHEMA_STEPS.length - 2);
    expect(SCHEMA_STEPS.findIndex((x) => x.includes('CREATE TABLE pauses'))).toBe(SCHEMA_STEPS.length - 1);
    SCHEMA_STEPS.slice(0, before).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    raw.prepare("INSERT INTO guard_checks (id, at, command, class, mode, agent_id, role, project_id, parser_version, classes_version) VALUES ('gc_old', ?, 'npm test', 'local', 'current', 'a', 'r', 'p', 'v', 1)").run(new Date().toISOString());
    const ddl = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'guard_checks'").get() as { sql: string }).sql;
    raw.close();
    const arch = new DatabaseSync(path.join(dir, 'archive.db')); arch.exec(ddl); arch.close();
    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: SCHEMA_STEPS.length - before });
    expect(db.columns('guard_checks')).toContain('check_id');
    expect(db.columns('guard_checks', 'archive')).toContain('check_id');
    expect(db.columns('guard_model_cache')).toEqual(['text_hash', 'parser_version', 'classes_version', 'prompt_version', 'class', 'model', 'at']);
    expect(db.get<any>('guard_checks', 'gc_old')).toMatchObject({ command: 'npm test', checkId: null, source: 'parser' });
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'guard_checks_check'")).toHaveLength(1);
    db.close();
  });

  it('adds compressed memory to a database of the previous version, keeping the journals', () => {
    const dir = tmp(); const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const step = SCHEMA_STEPS.findIndex((m) => m.includes('CREATE TABLE memory_sections'));
    // only the owner's pauses come after it
    expect(step).toBe(SCHEMA_STEPS.length - 2);
    // the database as the step before it left it, whatever that step is
    SCHEMA_STEPS.slice(0, step).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    raw.prepare("INSERT INTO projects (id, name, policy, memory, created_at) VALUES ('p1', 'Выдуманный', '{\"denyPatterns\":[],\"maxChars\":4000,\"allowCode\":true}', '- 2026-01-02: запись', ?)").run(new Date().toISOString());
    raw.close();
    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: 2 });
    expect(db.query<{ memory: string }>("SELECT memory FROM projects WHERE id = 'p1'")[0]!.memory).toBe('- 2026-01-02: запись');
    for (const t of ['memory_sections', 'memory_topics', 'memory_rules', 'memory_versions', 'memory_changes', 'memory_fts']) expect(db.query('SELECT name FROM sqlite_master WHERE name = ?', t), t).toHaveLength(1);
    expect(db.columns('memory_sections')).toEqual(['scope', 'owner_id', 'live_version_id', 'rules_reviewed_at', 'compressed_at', 'attempted_at', 'last_full_check_at', 'fails', 'withdrawn']);
    expect(db.columns('memory_versions', 'archive')).toEqual(db.columns('memory_versions'));
    expect(db.columns('memory_changes', 'archive')).toEqual(db.columns('memory_changes'));
    // the search index folds the case of Cyrillic words
    db.run("INSERT INTO memory_fts (scope, owner_id, kind, ref, title, summary, text) VALUES ('project', 'p1', 'topic', 't', 'Выкладка', '', 'Ёлка на СТЕНДЕ')");
    expect(db.query("SELECT ref FROM memory_fts WHERE memory_fts MATCH '\"стенде\" \"выкладка\"'")).toEqual([{ ref: 't' }]);
    db.close();
  });

  it('archives old rejected and superseded memory versions but keeps the newest ten of a section, and old changes but not an open dispute', async () => {
    const db = new Db(':memory:'); const NOW = Date.now();
    const days = (d: number, plus = 0) => new Date(NOW - d * 86_400_000 + plus).toISOString();
    const v = (id: string, status: string, at: string, owner = 'p1') => db.insert('memory_versions', { id, scope: 'project', ownerId: owner, createdAt: at, by: 'model', status, baseVersionId: null, snapshot: { topics: [] }, consumed: {}, rejectReason: null, model: null, costUsd: 0.1, notes: null });
    for (let i = 0; i < 12; i++) v(`old${String(i).padStart(2, '0')}`, i % 2 ? 'rejected' : 'superseded', days(120, i * 1000));
    v('live', 'live', days(200)); v('fresh', 'rejected', days(10));
    v('other', 'superseded', days(120), 'p2');   // the only version of another section: among its newest ten
    const ch = (id: string, kind: string, topic: string, at: string) => db.insert('memory_changes', { id, versionId: 'live', scope: 'project', ownerId: 'p1', kind, topic, before: 'было', after: '', reason: 'выдумано', sourceRef: null, createdAt: at, restoredAt: null });
    ch('c_old', 'removed', 'deploy', days(200)); ch('c_new', 'removed', 'deploy', days(20));
    ch('c_open', 'disputed', 'csv', days(200)); ch('c_done', 'disputed', 'ids', days(200));
    db.insert('memory_topics', { scope: 'project', ownerId: 'p1', slug: 'csv', title: 'CSV', summary: '', text: 'x', place: 'index', pin: null, redirectTo: null, disputed: { question: '?', a: { text: 'a', source_ref: 'topic:csv' }, b: { text: 'b', source_ref: 'topic:csv' }, asked_at: days(200), answer: null }, updatedAt: days(200) });
    const r = await runArchive(db, NOW);
    expect(ARCHIVE_POLICY).toMatchObject({ memoryVersionDays: 90, memoryVersionKeep: 10, memoryChangeDays: 180 });
    // newest ten of p1 by time: fresh, then old11..old03; old00..old02 are old, not live, and not among them
    expect(db.query<{ id: string }>('SELECT id FROM archive.memory_versions ORDER BY id').map((x) => x.id)).toEqual(['old00', 'old01', 'old02']);
    expect(r.memoryVersions).toBe(3);
    expect(db.query<{ id: string }>('SELECT id FROM main.memory_versions WHERE id IN (\'live\', \'fresh\', \'other\') ORDER BY id').map((x) => x.id)).toEqual(['fresh', 'live', 'other']);
    expect(db.query<{ id: string }>('SELECT id FROM archive.memory_changes ORDER BY id').map((x) => x.id)).toEqual(['c_done', 'c_old']);
    expect(r.memoryChanges).toBe(2);
    // the console reads them back from the archive
    const team = new Team({ db }); ensureBasics(team);
    expect(team.memory.version('old00')?.status).toBe('superseded');
    db.close();
  });

  it('adds the hand columns to the check log of the previous version and to its archive; old rows stay as they were', () => {
    const dir = tmp(); const file = path.join(dir, 'aya.db');
    const raw = new DatabaseSync(file);
    raw.exec('PRAGMA journal_mode = WAL; CREATE TABLE schema_version (v INTEGER NOT NULL)');
    const before = SCHEMA_STEPS.findIndex((m) => m.includes('ADD COLUMN request_id'));
    // part 4's cards and grants come right after part 5's hand columns, then compressed memory (A3), then the owner's pauses
    expect(SCHEMA_STEPS[before + 1]).toContain('CREATE TABLE guard_cards');
    expect(SCHEMA_STEPS[before + 2]).toContain('CREATE TABLE memory_sections');
    expect(SCHEMA_STEPS[before + 3]).toContain('CREATE TABLE pauses');
    expect(before).toBe(SCHEMA_STEPS.length - 4);
    SCHEMA_STEPS.slice(0, before).forEach((m, i) => { raw.exec(m); raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); });
    raw.prepare("INSERT INTO guard_checks (id, at, command, class, mode, agent_id, role, project_id, parser_version, classes_version, level) VALUES ('gc_old', ?, 'npm test', 'local', 'current', 'a', 'r', 'p', 'v', 1, 3)").run(new Date().toISOString());
    const ddl = (raw.prepare("SELECT sql FROM sqlite_master WHERE name = 'guard_checks'").get() as { sql: string }).sql;
    raw.close();
    const arch = new DatabaseSync(path.join(dir, 'archive.db')); arch.exec(ddl); arch.close();
    const db = new Db(file);
    expect(db.opened).toMatchObject({ migrated: SCHEMA_STEPS.length - before });
    for (const schema of ['main', 'archive']) expect(db.columns('guard_checks', schema)).toEqual(expect.arrayContaining(['server', 'tool', 'outcome', 'error', 'request_id']));
    expect(db.get<any>('guard_checks', 'gc_old')).toMatchObject({ command: 'npm test', source: 'parser', server: null, tool: null, outcome: null, error: null, requestId: null });
    expect(db.query("SELECT name FROM sqlite_master WHERE name = 'guard_checks_request'")).toHaveLength(1);
    db.close();
  });

  it('keeps the archive in a file next to the database', () => {
    const dir = tmp(); const db = new Db(path.join(dir, 'aya.db'));
    db.run('INSERT INTO archive.events (id, ts, type, actor_kind) VALUES (?,?,?,?)', 1, 'x', 't', 'system');
    db.close();
    expect(fs.existsSync(path.join(dir, 'archive.db'))).toBe(true);
    const raw = new DatabaseSync(path.join(dir, 'archive.db'));
    expect(raw.prepare('SELECT COUNT(*) n FROM events').get()).toEqual({ n: 1 });
    raw.close();
  });
});
