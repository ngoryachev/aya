// aya console: what the page knows and how it learns that something changed.
//
// The server sends `changed` batches over SSE: {epoch, rev, items: [{kind, id, projectId}]}. A query of a page
// declares which kinds it is built from; an entity on screen (a decision, a message...) is refetched on its own when
// its id comes; a list is read again only when something it does not hold yet changed. A new epoch (the server was
// restarted) or a revision the client has not seen after a reconnect reads the open page again, and so does a check
// once a minute and coming back to the tab. Reads go with the browser's ETag, so «nothing changed» costs a 304.

import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import { get } from './api.js';
import { retrier } from './retry.js';

// ------------------------------------------------------------------ the stream
const live = { epoch: null, rev: 0, connected: false };
const changeListeners = new Set();
const eventListeners = new Set();
const statusListeners = new Set();
/** `l(items)` for every batch; `l(null)` when everything has to be read again. */
export function onChanged(l) { changeListeners.add(l); return () => changeListeners.delete(l); }
/** Every event of the log as it is written. */
export function onEvent(l) { eventListeners.add(l); return () => eventListeners.delete(l); }
export function onStatus(l) { statusListeners.add(l); return () => statusListeners.delete(l); }
const stale = new Set();
function dispatch(items) {
  if (items) for (const it of items) if (it.id) stale.add(`${it.kind}:${it.id}`);
  for (const l of changeListeners) { try { l(items); } catch (e) { console.error(e); } }
}
/** Everything on screen is read again (with ETags: what did not change comes back as 304). */
export function resync() { dispatch(null); }
const setConnected = (v) => { live.connected = v; for (const l of statusListeners) l(v); };

export function connect() {
  let es = null;
  const open = () => {
    es = new EventSource('/api/events');
    es.addEventListener('hello', (m) => {
      const h = JSON.parse(m.data);
      // a restarted server, or writes made while the stream was down: what is on screen may be old
      const missed = live.epoch !== null && (h.epoch !== live.epoch || h.rev !== live.rev);
      live.epoch = h.epoch; live.rev = h.rev; setConnected(true);
      if (missed) resync();
    });
    es.addEventListener('changed', (m) => {
      const b = JSON.parse(m.data);
      if (b.epoch !== live.epoch) { live.epoch = b.epoch; live.rev = b.rev; resync(); return; }
      live.rev = b.rev; dispatch(b.items);
    });
    es.addEventListener('event', (m) => { const e = JSON.parse(m.data); for (const l of eventListeners) { try { l(e); } catch (err) { console.error(err); } } });
    es.onerror = () => { setConnected(false); es.close(); setTimeout(open, 2500); };
  };
  open();
  // a phone puts a background tab to sleep and drops its stream without a word: coming back reads the page again,
  // and a visible page checks once a minute in case the stream died silently
  document.addEventListener('visibilitychange', () => { if (!document.hidden) resync(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) resync(); });
  setInterval(() => { if (!document.hidden) resync(); }, 60_000);
}

// ------------------------------------------------------------------ queries
const cache = new Map();   // url → the last answer, so a page opened again shows at once what it had
/** Does a change concern the project on screen? Changes of no project (people, roles) concern every one. */
export const inProject = (projectId) => (it) => !it.projectId || !projectId || it.projectId === projectId;

/**
 * A read that follows the changes. `kinds`: what it is built from; `match(item, data)`: which of those concern it
 * (by default, those of the project); `throttle`: the least time between two reads, ms.
 */
export function useQuery(url, { kinds = [], match = null, throttle = 250 } = {}) {
  const [st, setSt] = useState(() => ({ data: url ? cache.get(url) : undefined, error: null, url }));
  const s = useRef({ busy: false, again: false, last: 0, timer: null, url, data: st.data, retry: null });
  s.current.url = url;
  const load = useCallback(async () => {
    const r = s.current; const u = r.url; if (!u) return;
    if (r.busy) { r.again = true; return; }
    r.busy = true;
    try { const data = await get(u); cache.set(u, data); r.retry?.ok(); if (r.url === u) { r.data = data; setSt({ data, error: null, url: u, stale: false }); } } catch (e) {
      // no connection: what is shown is marked stale and read again soon, and at once when the browser is back online
      if (e.network) r.retry?.failed();
      if (r.url === u) setSt((x) => ({ ...x, error: e, stale: !!e.network }));
    }
    finally { r.busy = false; r.last = Date.now(); if (r.again) { r.again = false; schedule(); } }
  }, []);
  if (!s.current.retry) s.current.retry = retrier(() => load());
  const schedule = useCallback(() => {
    const r = s.current; if (r.timer) return;
    r.timer = setTimeout(() => { r.timer = null; load(); }, Math.max(30, throttle - (Date.now() - r.last)));
  }, [throttle]);
  useEffect(() => {
    if (!url) return undefined;
    s.current.data = cache.get(url);
    setSt({ data: cache.get(url), error: null, url });
    load();
    const off = onChanged((items) => {
      if (!items) return schedule();
      if (items.some((it) => kinds.includes(it.kind) && (!match || match(it, s.current.data)))) schedule();
    });
    return () => { off(); clearTimeout(s.current.timer); s.current.timer = null; s.current.retry.ok(); };
  }, [url]);
  return { data: st.url === url ? st.data : cache.get(url), error: st.error, stale: !!st.stale, reload: load };
}

/**
 * One entity on screen: starts from what its list gave, and when a change names it, it alone is read again from
 * `url`. Gone on the server (404): null.
 */
export function useEntity(kind, id, initial, url) {
  const [data, setData] = useState(initial);
  const sig = useRef(JSON.stringify(initial));
  useEffect(() => { const n = JSON.stringify(initial); if (n !== sig.current) { sig.current = n; setData(initial); } }, [initial]);
  useEffect(() => {
    if (!url) return undefined;
    const key = `${kind}:${id}`;
    // a refetch lost to the network leaves the entity marked stale and is tried again, as a page read is
    const again = retrier(() => refetch());
    const refetch = () => get(url).then((d) => { stale.delete(key); again.ok(); sig.current = JSON.stringify(d); setData(d); }).catch((e) => { if (e.status === 404) setData(null); else if (e.network) { stale.add(key); again.failed(); } });
    if (stale.has(key)) refetch();
    const off = onChanged((items) => { if (items && items.some((it) => it.kind === kind && it.id === id)) refetch(); });
    return () => { off(); again.stop(); };
  }, [kind, id, url]);
  return data;
}

// ------------------------------------------------------------------ cards held still under the owner's hands
const releaseListeners = new Set();
let releaseTimer = null;
/** Something that held a card may have ended: an action finished, a field lost focus, a selection went away. */
export function release() { clearTimeout(releaseTimer); releaseTimer = setTimeout(() => { for (const l of releaseListeners) l(); }, 30); }
export function onRelease(l) { releaseListeners.add(l); return () => releaseListeners.delete(l); }
document.addEventListener('focusout', release);
document.addEventListener('selectionchange', release);
document.addEventListener('pointerup', release);

const EDITABLE = /^(INPUT|TEXTAREA|SELECT)$/;
/**
 * Whether a card must not change under the owner: an action of it is on its way, a field in it has focus or holds
 * an edit, a form in it is open, or text in it is selected.
 */
export function isHeld(el) {
  if (!el) return false;
  if (el.querySelector('[data-busy="1"],[data-dirty="1"],[data-form="open"]')) return true;
  const a = document.activeElement;
  if (a && a !== document.body && el.contains(a) && EDITABLE.test(a.tagName)) return true;
  const sel = document.getSelection();
  if (sel && !sel.isCollapsed && sel.rangeCount && el.contains(sel.getRangeAt(0).commonAncestorContainer)) return true;
  return false;
}
/**
 * The cards on screen by key, for a list that has to know whether a card that left it is still held. One key may be
 * on screen twice (a decision that moved from «open» to «history»): any of its cards held holds it.
 */
const cards = new Map();
export const cardHeld = (key) => [...(cards.get(key) ?? [])].some(isHeld);

/**
 * Cards the owner just acted on, by key: when such an item leaves its list, it left because of him, not elsewhere,
 * so it goes at once, even while a field of it still holds his text.
 */
const actedOn = new Map();
export function actedHere(el) {
  const key = el?.closest?.('[data-key]')?.dataset.key;
  if (!key) return;
  actedOn.set(key, Date.now());
  for (const [k, at] of actedOn) if (Date.now() - at > 60_000) actedOn.delete(k);
}
const leftByOwner = (key) => actedOn.has(key) && Date.now() - actedOn.get(key) <= 60_000;

/**
 * What a card shows: the value it had while it is held, the new one as soon as it is not. `changed`: a newer value
 * waits; `show()` takes it now.
 */
export function useHeld(value, key) {
  const ref = useRef(null);
  const sig = JSON.stringify(value);
  const [shown, setShown] = useState({ value, sig });
  const [changed, setChanged] = useState(false);
  const latest = useRef({ value, sig }); latest.current = { value, sig };
  const shownSig = useRef(sig); shownSig.current = shown.sig;
  useEffect(() => {
    if (!key) return undefined;
    const el = ref.current; const set = cards.get(key) ?? new Set(); set.add(el); cards.set(key, set);
    return () => { set.delete(el); if (!set.size) cards.delete(key); };
  }, [key]);
  useEffect(() => {
    if (sig === shown.sig) { setChanged(false); return; }
    if (isHeld(ref.current)) setChanged(true); else { setShown(latest.current); setChanged(false); }
  }, [sig]);
  useEffect(() => onRelease(() => {
    if (latest.current.sig !== shownSig.current && !isHeld(ref.current)) { setShown(latest.current); setChanged(false); }
  }), []);
  return { ref, shown: shown.value, changed, show: () => { setShown(latest.current); setChanged(false); } };
}

/**
 * A list whose items may leave it (approved elsewhere, decided in Telegram) while the owner works on one of them:
 * an item that left stays where it was, marked gone, as long as its card is held; then it goes.
 */
export function useStableList(items, keyOf) {
  const prev = useRef([]);
  const [, bump] = useState(0);
  useEffect(() => onRelease(() => { if (prev.current.some((x) => x.gone)) bump((n) => n + 1); }), []);
  const fresh = new Map((items || []).map((it) => [keyOf(it), it]));
  const out = []; const seen = new Set();
  for (const p of prev.current) {
    const k = p.key;
    if (fresh.has(k)) { out.push({ key: k, item: fresh.get(k), gone: false }); seen.add(k); }
    else if (!leftByOwner(k) && cardHeld(k)) out.push({ ...p, gone: true });
  }
  // new items go where the server put them, relative to the ones already shown
  const order = (items || []).map(keyOf);
  for (const [k, it] of fresh) if (!seen.has(k)) {
    const i = order.indexOf(k); const nextKnown = order.slice(i + 1).find((x) => seen.has(x));
    const at = nextKnown ? out.findIndex((x) => x.key === nextKnown) : out.length;
    out.splice(at < 0 ? out.length : at, 0, { key: k, item: it, gone: false }); seen.add(k);
  }
  // the server's order wins for everything that is still there
  const rank = new Map(order.map((k, i) => [k, i]));
  const kept = out.filter((x) => !x.gone).sort((a, b) => rank.get(a.key) - rank.get(b.key));
  let j = 0; const result = out.map((x) => (x.gone ? x : kept[j++]));
  prev.current = result;
  const drop = (k) => { prev.current = prev.current.filter((x) => x.key !== k); bump((n) => n + 1); };
  return result.map((x) => ({ ...x, drop: () => drop(x.key) }));
}
