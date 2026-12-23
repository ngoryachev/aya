import { describe, expect, it } from 'vitest';
import { makeTeam } from './fakes.js';
import { StubSession, stubHand } from './hand-stub.js';
import { callTool, TOOLS } from '../src/tools.js';
import { createProject } from '../src/seed.js';
import { consoleApi } from '../src/console-api.js';
import type { Agent } from '../src/types.js';
import type { GuardCheckRow } from '../src/guard/hook.js';

/** Test phase: edges of the read decision, the review list for reads and a hand restarted after close(). */

function setup(mode: 'table' | 'current', make?: () => StubSession) {
  const c = makeTeam(); c.runner.scripts = {};
  c.db.setSetting('guard', mode);
  const p = createProject(c.team, { name: 'Демо', goal: 'цель', executor: 'fake', start: false });
  const dev = c.team.agentsByRole(p.id, 'developer')[0]!;
  const h = stubHand(c.team, make);
  const tool = async (agent: Agent, name: string, args: Record<string, unknown>) => {
    const r = await callTool(TOOLS.find((t) => t.name === name)!, { team: c.team, agent }, args);
    let out: any = r.text; try { out = JSON.parse(r.text); } catch { /* text */ }
    return { ...r, out };
  };
  const rows = () => c.db.all<GuardCheckRow>('guard_checks', "source = 'hand' AND agent_id <> 'hand' ORDER BY at, rowid");
  return { ...c, p, dev, ...h, tool, rows, api: consoleApi(c.team, c.runtime) };
}

describe('outside_read in table: read tools whose names carry a people word', () => {
  it('slack_read_list_comments is a read, not refused as people-facing', async () => {
    const s = setup('table');
    const r = await s.tool(s.dev, 'outside_read', { request: 'комментарии', reason: 'узнать', tool: 'slack_read_list_comments', params: { list_id: 'L0INVENT1' } });
    expect(r.isError).toBe(false);
    expect(s.session().work().map((c) => c.tool)).toEqual(['mcp__claude_ai_Slack__slack_read_list_comments']);
    expect(s.rows()).toEqual([expect.objectContaining({ class: 'ext.read', decision: 'run', outcome: 'ok' })]);
  });
});

describe('outside_read at level 2 in table', () => {
  it('a read made at once is listed for review; one the owner approved is not', async () => {
    const s = setup('table');
    s.team.guardTable.setLevel('ext.read', 'developer', 2);
    const READ = { request: 'тред', reason: 'дата', tool: 'slack_read_thread', params: { channel_id: 'C0INVENT01', message_ts: '1796133144.738129' } };
    expect((await s.tool(s.dev, 'outside_read', READ)).isError).toBe(false);
    let g = s.api.guardChecks(s.p.id, undefined, undefined, undefined, undefined, { review: true });
    expect(g.items).toHaveLength(1);
    // the owner turns on approval of reads: the next one waits, is approved, and is his review
    s.team.gateway.setApprovalRule('read', '*', true);
    const r = await s.tool(s.dev, 'outside_read', READ);
    expect(r.out).toMatchObject({ status: 'pending_approval' });
    await s.team.gateway.approve(r.out.request_id);
    expect(s.rows().map((x) => [x.level, x.decision, x.reviewedBy ?? null])).toEqual([[2, 'run_review', null], [2, 'run', 'owner']]);
    g = s.api.guardChecks(s.p.id, undefined, undefined, undefined, undefined, { review: true });
    expect(g.items).toHaveLength(1);
    expect(s.api.guardChecks(s.p.id).counts['ext.read']).toBe(2);
  });
});

describe('close() during a start, then a new call', () => {
  it('the hand starts again and the call runs', async () => {
    const c = makeTeam();
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    let n = 0;
    const { hand, sessions } = stubHand(c.team, () => {
      const s = new StubSession(); const first = n++ === 0;
      if (first) s.status = async () => { await gate; throw new Error('session closed'); };
      return s;
    });
    const starting = hand.servers().catch((e: Error) => e);
    await new Promise((r) => setTimeout(r, 5));
    hand.close(); release();
    expect(String(await starting)).toContain('рука закрыта');
    expect(sessions[0]!.closes).toBeGreaterThan(0);
    const r = await hand.call('Acme Notes', 'notes_search', { q: 'x' }, { agentId: 'a1', role: 'developer', projectId: 'p1', taskId: null, klass: 'ext.read', level: 3, decision: 'run', mode: 'table', why: 'тест' } as any);
    expect(r.isError).toBe(false);
    expect(hand.state).toBe('ready');
    expect(sessions).toHaveLength(2);
    expect(c.db.all('events', "type = 'agent.report'")).toHaveLength(0);
  });
});
