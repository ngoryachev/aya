import crypto from 'node:crypto';
import type { Team } from './team.js';

/** How long a pass in a link stays good, and how long the console remembers a browser that came in. */
export const PASS_TTL_MS = 24 * 60 * 60 * 1000;
export const COOKIE_DAYS = 30;

function safeEq(a: string, b: string) { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); }

/** The console's own key: made once, kept in the database. */
export function ensureToken(team: Team): string {
  let t = team.db.setting('token');
  if (!t) { t = crypto.randomBytes(24).toString('base64url'); team.db.setSetting('token', t); }
  return t;
}

const sign = (token: string, until: number) => crypto.createHmac('sha256', token).update(`pass:${until}`).digest('base64url').slice(0, 22);

/**
 * A pass for a link in a notification: it lets a browser in for a day, without the console's key itself going into
 * the chat. Once used, the browser keeps a cookie; the link alone is worth nothing after the day.
 */
export function issuePass(token: string, at = Date.now(), ttl = PASS_TTL_MS): string {
  const until = Math.floor((at + ttl) / 1000).toString(36);
  return `${until}.${sign(token, Number.parseInt(until, 36))}`;
}

export function checkPass(token: string, pass: string, at = Date.now()): boolean {
  const [u, mac] = pass.split('.');
  if (!u || !mac || !/^[0-9a-z]+$/.test(u)) return false;
  const until = Number.parseInt(u, 36);
  return until * 1000 > at && safeEq(mac, sign(token, until));
}

/** A link to a page of the console that opens on any device: the page of its project, with a fresh pass. */
export function consoleLink(team: Team, publicUrl: string, page: string, projectId: string | null = null, at = Date.now()): string {
  const project = projectId ? `&project=${encodeURIComponent(projectId)}` : '';
  return `${publicUrl.replace(/\/$/, '')}/?p=${issuePass(ensureToken(team), at)}${project}#${page}`;
}
