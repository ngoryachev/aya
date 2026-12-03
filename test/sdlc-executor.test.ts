import { afterEach, describe, expect, it, vi } from 'vitest';
import { SdlcExecutor } from '../src/executor.js';

/** A stand-in for the sdlc server: refuses a comment on the decisions it has nowhere to deliver one for. */
function server(refuse: (body: { decision: string; comment?: string }) => string | null) {
  const sent: { decision: string; comment?: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body); sent.push(body);
    const error = refuse(body);
    return { ok: !error, status: error ? 400 : 200, json: async () => (error ? { error } : {}) };
  });
  return sent;
}
afterEach(() => vi.unstubAllGlobals());

describe('answering the executor', () => {
  const sdlc = () => new SdlcExecutor('http://sdlc.test', 'token', null);

  it('sends the answer again without the comment when the executor has nowhere to deliver it', async () => {
    const sent = server((b) => (b.comment ? 'pr_feedback: a comment is not delivered with skip; answer approve to pass guidance' : null));
    await sdlc().answer('h1', { decision: 'skip', comment: 'Эти замечания уже рассмотрены.' });
    expect(sent).toEqual([{ decision: 'skip', comment: 'Эти замечания уже рассмотрены.' }, { decision: 'skip' }]);
  });

  it('keeps the comment where it is delivered, and does not hide other refusals', async () => {
    const ok = server(() => null);
    await sdlc().answer('h1', { decision: 'approve', comment: 'С поправкой.' });
    expect(ok).toEqual([{ decision: 'approve', comment: 'С поправкой.' }]);
    const other = server(() => 'request_changes needs a comment or at least one finding marked to fix');
    await expect(sdlc().answer('h1', { decision: 'request_changes', comment: 'x' })).rejects.toThrow(/needs a comment/);
    expect(other).toHaveLength(1);   // not retried
  });
});
