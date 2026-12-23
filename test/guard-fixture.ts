import { vi } from 'vitest';
import { makeTeam } from './fakes.js';
import { createProject } from '../src/seed.js';
import { OWNER } from '../src/team.js';
import { finalVerdict, guardHook, guardMode, type GuardCheckRow, type GuardRunCtx } from '../src/guard/hook.js';
import { EMPTY_HOSTS, type Verdict } from '../src/guard/classify.js';
import type { Axes, ClassId } from '../src/guard/axes.js';
import type { ServiceClassifier } from '../src/guard/model.js';
import type { GuardCardRow } from '../src/guard/cards.js';
import type { Wakeup } from '../src/types.js';

/** Plausible axes for a class, for the fake classifier; `unknown` has none. */
function axesOf(k: ClassId): Axes {
  if (k === 'unknown') return { action: null, place: null, reversibility: null, scope: null };
  const [place, kind] = k.split('.') as [string, string | undefined];
  const p = (place === 'ext' ? (kind === 'read' ? 'ext.listed' : 'ext.other') : place) as Axes['place'];
  const irreversible = kind === 'irreversible' || kind === 'delete';
  const action: Axes['action'] = kind === 'read' || kind === undefined && place === 'local' ? 'read' : kind === 'deploy' ? 'deploy' : kind === 'delete' ? 'delete' : kind === 'send' ? 'send' : 'write';
  return { action, place: p, reversibility: irreversible ? 'irreversible' : 'reversible', scope: k.endsWith('.bulk') ? 'bulk' : 'one' };
}

/**
 * A team with a project, its developer and a task of his, and the guard's hook wired as the runtime wires it, with a
 * classifier that gives each command the class the test sets (`repo.write.bulk`, level 1 for a developer, by default).
 * Only `Date` is faked: every command is a second later than the one before.
 */
export function gateFixture(mode: 'table' | 'current' = 'table') {
  const c = makeTeam(); c.runner.scripts = {};
  c.db.setSetting('guard', mode);
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
  const task = c.team.createTask({ projectId: p.id, title: 'Починить кэш', assigneeId: dev.id }, OWNER);
  const classes = new Map<string, ClassId>();
  const opinion: { model?: ServiceClassifier } = {};
  vi.useFakeTimers({ toFake: ['Date'] });
  let clock = Date.parse('2026-12-23T10:00:00.000Z');
  vi.setSystemTime(clock);
  const classify = async (command: string): Promise<Verdict> => {
    const k = classes.get(command) ?? 'repo.write.bulk';
    return { class: k, parts: [{ text: command, axes: axesOf(k), class: k, why: `fake: ${k}` }], why: `fake: ${k}` };
  };
  const ctx = (o: Partial<GuardRunCtx> = {}): GuardRunCtx => ({
    agentId: dev.id, role: 'developer', projectId: p.id, taskId: task.id, protectedBranches: ['main'], cwd: '/opt/demo/wc', secrets: ['demo-secret-value-123'],
    mode: guardMode(c.db), hosts: EMPTY_HOSTS, table: { levels: () => c.team.guardTable.levels('developer', p.id) },
    record: (row) => { c.team.guardTable.record(row); }, classify, branchOf: async () => 'feat', model: opinion.model,
    decideDeps: { table: c.team.guardTable, grants: c.team.guardGrants }, ownerAsk: c.team.ownerAsks.shell,
    tx: (fn) => c.db.tx(fn), setDecision: (id, v) => { c.team.guardTable.setDecision(id, v); }, final: (id) => finalVerdict(c.db, id), repo: 'app',
    ...o,
  });
  let n = 0;
  const input = (command: string, description?: string) => ({ hook_event_name: 'PreToolUse', session_id: 's', transcript_path: '/tmp/x', cwd: '/opt/demo/wc', tool_name: 'Bash', tool_input: { command, ...(description ? { description } : {}) }, tool_use_id: `toolu_${++n}` }) as never;
  /** One Bash call of the developer through the hook: what the hook answered. */
  const run = async (command: string, o: Partial<GuardRunCtx> & { description?: string } = {}): Promise<any> => {
    vi.setSystemTime(clock += 1000);
    const { description, ...rest } = o;
    return guardHook(ctx(rest))(input(command, description), undefined, { signal: new AbortController().signal });
  };
  /** Moves the clock on. */
  const later = (ms: number) => { vi.setSystemTime(clock += ms); };
  const parserRows = () => c.db.all<GuardCheckRow>('guard_checks', "source = 'parser' ORDER BY at, id");
  const lastParser = () => parserRows().at(-1)!;
  const cards = () => c.db.all<GuardCardRow>('guard_cards', '1=1 ORDER BY created_at, id');
  const wakes = (reason: string) => c.db.all<Wakeup>('wakeups', 'agent_id = ? AND reason = ? ORDER BY created_at', dev.id, reason);
  const reports = () => c.team.events({ projectId: p.id }).filter((e) => e.type === 'agent.report');
  const denied = (out: any): string | null => out?.hookSpecificOutput?.permissionDecision === 'deny' ? String(out.hookSpecificOutput.permissionDecisionReason) : null;
  return { ...c, p, dev, task, classes, opinion, ctx, run, later, parserRows, lastParser, cards, wakes, reports, denied };
}
