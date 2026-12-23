import type { Team } from '../src/team.js';
import { HAND_CAPABILITY, handFor, type Hand, type HandCallResponse, type HandDeps, type HandServer, type HandSession } from '../src/hand.js';

/** Invented connectors: a Slack and a notes service, with the annotations their tools declare. */
export const SERVERS = (): HandServer[] => [
  {
    name: 'claude.ai Slack', status: 'connected', tools: [
      { name: 'slack_read_user_profile', annotations: { readOnly: true } },
      { name: 'slack_read_thread', annotations: { readOnly: true } },
      { name: 'slack_read_channel', annotations: { readOnly: true } },
      { name: 'slack_send_message' },
      { name: 'slack_add_reaction' },
      { name: 'slack_get_file_upload_url' },
      { name: 'slack_complete_file_upload' },
    ],
  },
  {
    name: 'Acme Notes', status: 'connected', tools: [
      { name: 'notes_search', annotations: { readOnly: true } },
      { name: 'notes_update' },
      { name: 'notes_purge', annotations: { destructive: true } },
      { name: 'notes_archive', annotations: { readOnly: true, destructive: true } },
      { name: 'notes_post_update' },
      { name: 'notes_list_comments', annotations: { readOnly: true } },
    ],
  },
];

/** A scripted service session: no SDK, no connector. Every `mcp_call` is recorded; answers are scripted per tool. */
export class StubSession implements HandSession {
  servers: HandServer[] = SERVERS();
  caps: string[] = [HAND_CAPABILITY];
  calls: { tool: string; args: Record<string, unknown> }[] = [];
  answers: Record<string, (args: Record<string, unknown>) => HandCallResponse | Promise<HandCallResponse>> = {};
  closes = 0;
  /** The probe read fails with this error, when set. */
  probeFails: string | null = null;
  async status() { return structuredClone(this.servers); }
  async capabilities() { return [...this.caps]; }
  async call(tool: string, args: Record<string, unknown>): Promise<HandCallResponse> {
    this.calls.push({ tool, args });
    if (tool.endsWith('slack_read_user_profile') && this.probeFails) throw new Error(this.probeFails);
    const a = this.answers[tool.replace(/^mcp__[A-Za-z0-9_-]+?__/, '')] ?? this.answers[tool];
    if (a) return a(args);
    if (tool.endsWith('slack_read_user_profile')) return { content: [{ type: 'text', text: 'User ID: U0OWNER01\nName: Тестовый владелец' }] };
    return { content: [{ type: 'text', text: `ответ ${tool}` }] };
  }
  close() { this.closes++; }
  /** The calls other than the probe. */
  work() { return this.calls.filter((c) => !c.tool.endsWith('slack_read_user_profile')); }
}

/** The hand of a test team on a stub session; `sessions` collects every session it started. */
export function stubHand(team: Team, make: () => StubSession = () => new StubSession(), o: Partial<HandDeps> = {}): { hand: Hand; sessions: StubSession[]; session: () => StubSession } {
  const sessions: StubSession[] = [];
  const hand = handFor(team, () => { const s = make(); sessions.push(s); return s; }, { pollMs: 1, ...o });
  team.hand = hand;
  return { hand, sessions, session: () => sessions[sessions.length - 1]! };
}
