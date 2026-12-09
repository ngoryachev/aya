// aya console: requests to the server. Reads are plain GETs that the browser revalidates by ETag; an action carries a
// request id, gives up after 20 seconds and is sent once more with the same id when the connection dropped, so the
// server answers it from memory instead of doing it twice. A failed action stays on screen until the owner closes it.

const TIMEOUT = 20_000;

/** A request id: random, and available on a page opened over plain http (where crypto.randomUUID is not). */
export function requestId() {
  const b = new Uint8Array(12); crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ what went wrong, kept on screen
let errors = []; const errorListeners = new Set();
const emitErrors = () => { for (const l of errorListeners) l(errors); };
export const errorBar = {
  list: () => errors,
  subscribe(l) { errorListeners.add(l); return () => errorListeners.delete(l); },
  push(e) { errors = [...errors.filter((x) => x.key !== e.key), { ...e, at: new Date() }]; emitErrors(); },
  dismiss(key) { errors = errors.filter((x) => x.key !== key); emitErrors(); },
};

/** An error of the server, with its status; `network`: the request did not get an answer at all. */
export class ApiError extends Error {
  constructor(message, status, network = false) { super(message); this.status = status; this.network = network; }
}

async function once(method, path, body, rid) {
  const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), TIMEOUT);
  try {
    const r = await fetch(`/api${path}`, {
      method, signal: ctl.signal, credentials: 'same-origin',
      headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(rid ? { 'x-request-id': rid } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = { text }; }
    if (!r.ok) throw new ApiError(j.error || `${r.status}`, r.status);
    return j;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw new ApiError(ctl.signal.aborted ? 'Сервер не ответил за 20 секунд' : 'Нет связи с сервером', 0, true);
  } finally { clearTimeout(timer); }
}

/** A read. Errors are the caller's to show. */
export const get = (path) => once('GET', path);

/**
 * An action. The same request id goes with the retry: if the first one reached the server and only the answer was
 * lost, the server answers from memory. A failure is put on the error bar with a button to try again (same id).
 */
export async function act(method, path, body, { quiet = false, rid = requestId() } = {}) {
  const attempt = async () => {
    try { return await once(method, path, body, rid); } catch (e) {
      if (!(e instanceof ApiError) || !e.network) throw e;
      await new Promise((r) => setTimeout(r, 800));
      return await once(method, path, body, rid);
    }
  };
  try { const r = await attempt(); errorBar.dismiss(rid); return r; } catch (e) {
    if (!quiet) errorBar.push({ key: rid, text: e.message, what: `${method} ${path}`, retry: e.network ? () => act(method, path, body, { rid }).catch(() => {}) : null });
    throw e;
  }
}

// ------------------------------------------------------------------ the short note after an action that went well
let toastTimer = null;
export function toast(text) {
  const t = document.getElementById('toast'); if (!t) return;
  t.textContent = text; t.hidden = false; clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2200);
}
