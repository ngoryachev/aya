import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import type { McpHttpServerConfig, McpStdioServerConfig, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { RoleMcpServer } from './types.js';
import { callTool, WEB_TOOLS } from './tools.js';
import type { AgentRunner, RunResult, RunSpec, TurnUsage } from './runtime.js';
import { denyAllHook, guardHook } from './guard/hook.js';

const BLOCKED = ['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'AskUserQuestion', 'TodoWrite'];

/**
 * The only way out of an agent's session is the team tools. The account's own connectors (Slack, mail, drive) attach
 * to any session of a logged-in account regardless of setting sources, and the built-in set holds tools that reach
 * outside (schedules, remote triggers, notifications): both are left out, not just denied by the permission mode.
 */
const SEALED = { strictMcpConfig: true, tools: ['Read', 'Glob', 'Grep'] };

/**
 * With a working copy the agent works like a person at a terminal: a shell for everyone, file edits for the roles that
 * write code, the repository's own instructions and skills. The connectors stay out, so people are still written to
 * through the gateway only; a short list of irreversible commands is refused.
 */
const SHELL = ['Read', 'Glob', 'Grep', 'Bash', 'Skill'];
const EDIT = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/** The agent's own process must not look like a nested Claude Code session. */
function cleanEnv(): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) { if (k === 'CLAUDECODE' || k === 'CLAUDE_CODE_ENTRYPOINT' || k.startsWith('AYA_')) continue; out[k] = v; }
  return { ...out, ...NO_BACKGROUND };
}

/**
 * A turn ends with its first result and the session's process with it, so a command sent to the background is killed
 * then, and the notice that it finished never comes: the agent waits for nothing. Commands run in the foreground only,
 * and a long one (a deploy) may take up to an hour.
 */
export const NO_BACKGROUND = { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', BASH_MAX_TIMEOUT_MS: '3600000' };

/**
 * The outside tool servers of the agent's role and the tools it may call on them. Only the listed tools are allowed:
 * the session runs without asking, so the rest of a server is refused. A `${NAME}` in a variable is taken from the
 * owner's keys (or the service's environment), so a secret is not kept in the database.
 */
export function roleServers(list: RoleMcpServer[], secret: (name: string) => string | undefined = (n) => process.env[n]): { servers: Record<string, McpStdioServerConfig | McpHttpServerConfig>; allowed: string[] } {
  const servers: Record<string, McpStdioServerConfig | McpHttpServerConfig> = {}; const allowed: string[] = [];
  const fill = (o: Record<string, string> | undefined) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, v.replace(/\$\{([A-Z0-9_]+)\}/gi, (_, n: string) => secret(n) ?? '')]));
  for (const m of list) {
    if (m.name === 'team') continue;
    if (m.url) servers[m.name] = { type: 'http', url: m.url, headers: fill(m.headers) };
    else if (m.command) {
      // a server written by somebody else gets what it needs to start and what the role gave it, not the service's secrets
      const base = Object.fromEntries(['PATH', 'HOME', 'LANG', 'TZ'].filter((k) => process.env[k]).map((k) => [k, process.env[k]!]));
      servers[m.name] = { type: 'stdio', command: m.command, args: m.args ?? [], env: { ...base, ...fill(m.env) } };
    } else continue;
    allowed.push(...m.tools.map((t) => `mcp__${m.name}__${t}`));
  }
  return { servers, allowed };
}

/**
 * The tokens of a turn from the `usage` of the SDK's result message (main loop only). A field the SDK did not send
 * stays null, never 0; the cache write falls back to the sum of its 5-minute and 1-hour parts. No usage at all: undefined.
 */
export function usageOf(u: unknown): TurnUsage | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const o = u as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  let cacheCreation = num(o.cache_creation_input_tokens);
  if (cacheCreation === null && o.cache_creation && typeof o.cache_creation === 'object') {
    const c = o.cache_creation as Record<string, unknown>; const m5 = num(c.ephemeral_5m_input_tokens); const h1 = num(c.ephemeral_1h_input_tokens);
    if (m5 !== null || h1 !== null) cacheCreation = (m5 ?? 0) + (h1 ?? 0);
  }
  return { input: num(o.input_tokens), output: num(o.output_tokens), cacheCreation, cacheRead: num(o.cache_read_input_tokens) };
}

const userMessage = (text: string): SDKUserMessage => ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage);

/** Runs an agent's turn as a Claude session with the team tools as an in-process MCP server and read-only file tools. */
export class SdkRunner implements AgentRunner {
  constructor(private opts: { maxTurns?: number } = {}) {}

  async run(spec: RunSpec): Promise<RunResult> {
    const server = createSdkMcpServer({
      name: 'team', version: '1.0.0',
      tools: spec.tools.map((t) => tool(t.name, t.description, t.schema, async (args: unknown) => {
        const r = await callTool(t, spec.ctx, args);
        return { content: [{ type: 'text' as const, text: r.text }], isError: r.isError };
      })),
    });
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    spec.signal.addEventListener('abort', onAbort);
    // streaming input keeps the session open for the in-process tools; it is closed once the result arrives
    let finish!: () => void; const finished = new Promise<void>((r) => { finish = r; });
    async function* input(): AsyncGenerator<SDKUserMessage> { yield userMessage(spec.prompt); await finished; }

    const ws = spec.workspace ?? null;
    const outside = roleServers(spec.role.mcp ?? [], (n) => spec.ctx.team.secret(n));
    // web reading only for a role the owner gave it to
    const web = (spec.role.tools ?? []).filter((t) => WEB_TOOLS.includes(t));
    const builtIn = [...(ws ? [...SHELL, ...(ws.write ? EDIT : [])] : SEALED.tools), ...web];
    const result: RunResult = { sessionId: spec.resume, costUsd: 0, turns: 0, text: '' };
    try {
      const q = query({
        prompt: input(),
        options: {
          cwd: spec.cwd, systemPrompt: spec.systemPrompt, model: spec.model ?? undefined, resume: spec.resume ?? undefined,
          mcpServers: { team: server, ...outside.servers }, allowedTools: [...spec.tools.map((t) => `mcp__team__${t.name}`), ...outside.allowed, ...builtIn], disallowedTools: [...BLOCKED.filter((t) => !builtIn.includes(t)), ...(ws?.deny ?? [])],
          permissionMode: 'dontAsk', maxTurns: this.opts.maxTurns ?? (ws ? 200 : 40), settingSources: ws ? ['project'] : [], strictMcpConfig: true, tools: builtIn, abortController, env: { ...cleanEnv(), ...(ws?.env ?? {}) },
          // the guard: every shell command is classified and logged; with guard=table a level-1 command is denied before it runs (the refused commands stay as they are)
          ...(ws && spec.guard ? { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [guardHook(spec.guard)] }] } }
            : ws && spec.guardFailed ? { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [denyAllHook()] }] } } : {}),
        },
      });
      for await (const m of q) {
        if (m.type === 'system' && m.subtype === 'init') result.sessionId = m.session_id;
        if (m.type === 'assistant') {
          for (const b of m.message.content) {
            if (b.type === 'text' && b.text.trim()) spec.onProgress?.(b.text);
            if (b.type === 'tool_use' && (b.name === 'Bash' || EDIT.includes(b.name))) { const i = b.input as { command?: string; file_path?: string }; spec.onAction?.(b.name, b.name === 'Bash' ? String(i.command ?? '') : String(i.file_path ?? '')); }
            // what the agent does with a tool server of its role (mail, calendar…) is seen by the owner, like its shell
            else if (b.type === 'tool_use' && b.name.startsWith('mcp__') && !b.name.startsWith('mcp__team__')) spec.onAction?.(b.name, JSON.stringify(b.input ?? {}));
          }
        }
        if (m.type === 'result') {
          result.sessionId = m.session_id || result.sessionId; result.costUsd = m.total_cost_usd ?? 0; result.turns = m.num_turns ?? 0;
          result.usage = usageOf(m.usage);
          if (m.subtype === 'success') result.text = m.result ?? '';
          else result.error = `${m.subtype}${'errors' in m && Array.isArray(m.errors) && m.errors.length ? `: ${m.errors.join('; ')}` : ''}`;
          finish();
          break;
        }
      }
    } catch (e) {
      if (!result.text && !result.error) result.error = e instanceof Error ? e.message : String(e);
    } finally { finish(); spec.signal.removeEventListener('abort', onAbort); }
    return result;
  }

  async brief(system: string, prompt: string, timeoutMs = 60_000): Promise<string> {
    const abortController = new AbortController();
    const timer = setTimeout(() => abortController.abort(), timeoutMs);
    try {
      const q = query({ prompt, options: { systemPrompt: system, maxTurns: 1, permissionMode: 'dontAsk', disallowedTools: [...BLOCKED, 'Read', 'Glob', 'Grep'], settingSources: [], strictMcpConfig: true, tools: [], abortController, env: cleanEnv() } });
      for await (const m of q) if (m.type === 'result') return m.subtype === 'success' ? m.result : '';
      return '';
    } finally { clearTimeout(timer); }
  }
}
