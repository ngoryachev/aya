import { query } from '@anthropic-ai/claude-agent-sdk';
import { cleanEnv } from '../connector.js';
import { COMPRESS_JSON_SCHEMA } from './schema.js';

/** How long one call of the pass may take. The first pass over a large section (a project journal of ~250k characters) writes every topic out at once and runs past ten minutes. */
export const COMPRESS_TIMEOUT_MS = 30 * 60_000;

export interface CompressCall { system: string; prompt: string; model: string | null; maxBudgetUsd: number; signal?: AbortSignal }
/**
 * The model's answer: the structured output (or the parsed text), what the call cost, and why it failed. `budget`: the
 * call was cut by its spend limit.
 */
export interface CompressReply { output: unknown; costUsd: number; error?: string; budget?: boolean; model?: string | null }
export interface CompressModel { run(call: CompressCall): Promise<CompressReply> }

const parse = (text: unknown): unknown => {
  if (typeof text !== 'string') return text ?? null;
  const s = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(s); } catch { return null; }
};

/**
 * The pass through the agent SDK, the way the guard's service model is called: no tools, no settings, no session kept,
 * the answer held to the JSON schema. The spend limit is the SDK's own (`maxBudgetUsd`).
 */
export function sdkCompressModel(): CompressModel {
  return {
    async run(c) {
      const abortController = new AbortController();
      const onAbort = () => abortController.abort();
      c.signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => abortController.abort(), COMPRESS_TIMEOUT_MS); timer.unref?.();
      let cost = 0;
      try {
        const q = query({
          prompt: c.prompt,
          options: {
            systemPrompt: c.system, ...(c.model ? { model: c.model } : {}), tools: [], allowedTools: [], settingSources: [], strictMcpConfig: true, permissionMode: 'dontAsk',
            persistSession: false, maxTurns: 2, abortController, env: cleanEnv(), maxBudgetUsd: c.maxBudgetUsd, outputFormat: { type: 'json_schema', schema: COMPRESS_JSON_SCHEMA },
          },
        });
        for await (const m of q) {
          if (m.type !== 'result') continue;
          cost = m.total_cost_usd ?? 0;
          if (m.subtype === 'error_max_budget_usd') return { output: null, costUsd: cost, error: 'лимит расхода на проход', budget: true, model: c.model };
          if (m.subtype !== 'success') return { output: null, costUsd: cost, error: m.subtype, model: c.model };
          return { output: m.structured_output !== undefined && m.structured_output !== null ? m.structured_output : parse(m.result), costUsd: cost, model: c.model };
        }
        return { output: null, costUsd: cost, error: 'нет ответа', model: c.model };
      } catch (e) {
        return { output: null, costUsd: cost, error: abortController.signal.aborted ? 'прервано по времени' : e instanceof Error ? e.message : String(e), model: c.model };
      } finally { clearTimeout(timer); c.signal?.removeEventListener('abort', onAbort); }
    },
  };
}
