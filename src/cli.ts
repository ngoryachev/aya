#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { serve } from '@hono/node-server';
import { Db } from './db.js';
import { Team } from './team.js';
import { Runtime } from './runtime.js';
import { SdkRunner } from './sdk-runner.js';
import { SdlcExecutor, type Executor } from './executor.js';
import { createHttpApp, ensureToken } from './http.js';
import { ensureBasics } from './seed.js';
import { OwnerNotifier, TelegramTarget } from './notify.js';
import { OwnerBot, ProjectBots } from './bots.js';
import { Secrets } from './secrets.js';
import { SlackConnector } from './connector.js';
import { JiraTracker } from './jira.js';
import { Workspaces } from './workspace.js';
import { CommandChannel } from './command-channel.js';
import { scheduleArchive } from './archive.js';
import { handFor, sdkHandSession } from './hand.js';
import { MemoryCompressor } from './memory/compress.js';
import { sdkCompressModel } from './memory/model.js';

function arg(name: string, def?: string): string | undefined { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : def; }

async function main() {
  const cmd = process.argv[2] ?? 'serve';
  if (cmd !== 'serve') { console.log('usage: aya serve [--port 7450] [--host 127.0.0.1] [--home ~/.aya] [--model <id>] [--telegram sdlc] [--jira sdlc] [--public-url <url>]'); process.exit(cmd === 'help' ? 0 : 1); }
  const home = arg('home', process.env.AYA_HOME ?? path.join(os.homedir(), '.aya'))!;
  const port = Number(arg('port', process.env.AYA_PORT ?? '7450'));
  const host = arg('host', process.env.AYA_HOST ?? '127.0.0.1')!;

  const executors: Record<string, Executor> = {};
  try { executors.sdlc = SdlcExecutor.fromLocalConfig(); } catch (e) { console.warn(`[aya] sdlc is not available as an executor: ${e instanceof Error ? e.message : String(e)}`); }

  // a database of an earlier version is copied to aya.db.before-console before it is migrated; without the copy it is not touched
  const db = new Db(path.join(home, 'aya.db'));
  if (db.opened.backup) console.log(`[aya] the database before the migration: ${db.opened.backup}`);
  if (db.opened.vacuumed) console.log('[aya] the database was compacted after the migration');
  const team = new Team({ db, executors });
  // the owner's keys: written in the console, read by the project bots and the role tool servers
  team.secrets = new Secrets(process.env.AYA_SECRETS_FILE ?? path.join(home, 'secrets.env'));
  ensureBasics(team);
  // the gateway reads and writes Slack through the owner's own connector, in a service session
  const slack = new SlackConnector({ model: arg('model', process.env.AYA_MODEL) ?? null, serviceModel: process.env.AYA_SERVICE_MODEL || 'claude-haiku-5-5' });
  team.gateway.reader = slack;
  // the guard's connector hand: one service session, started on the first call, calling connector tools without a model
  team.hand = handFor(team, sdkHandSession);
  // the company tracker: Jira with the account sdlc already uses (--jira sdlc), or its own (AYA_JIRA_BASE_URL, AYA_JIRA_EMAIL, AYA_JIRA_TOKEN)
  const jira = arg('jira', process.env.AYA_JIRA);
  try {
    const own = process.env.AYA_JIRA_BASE_URL && process.env.AYA_JIRA_EMAIL && process.env.AYA_JIRA_TOKEN ? new JiraTracker({ baseUrl: process.env.AYA_JIRA_BASE_URL, email: process.env.AYA_JIRA_EMAIL, token: process.env.AYA_JIRA_TOKEN }) : null;
    const tracker = jira === 'sdlc' ? JiraTracker.fromSdlc() : own;
    if (tracker) { team.gateway.tracker = tracker; console.log(`[aya] tracker: Jira${jira === 'sdlc' ? ' (the sdlc account)' : ''}`); }
  } catch (e) { console.warn(`[aya] Jira is not connected, the tracker is simulated: ${e instanceof Error ? e.message : String(e)}`); }
  team.gateway.channels.set('slack', slack);   // personas whose channel is `slack` are written to for real, from the owner's account
  // personas whose channel is `telegram` are written to from the owner's Telegram account by an outside command (AYA_TELEGRAM_CHANNEL)
  if (process.env.AYA_TELEGRAM_CHANNEL?.trim()) { team.gateway.channels.set('telegram', new CommandChannel('telegram', process.env.AYA_TELEGRAM_CHANNEL.trim())); console.log('[aya] telegram channel: on (the owner\'s account, every message approved by him)'); }
  const runtime = new Runtime(team, new SdkRunner(), { defaultModel: arg('model', process.env.AYA_MODEL) ?? null, serviceModel: process.env.AYA_SERVICE_MODEL || 'claude-haiku-5-5', workspaces: new Workspaces(home, { secret: (n) => team.secret(n) }) });
  const app = createHttpApp(team, runtime);
  // notifications outside the console: aya's own bot (key AYA_BOT_TOKEN or AYA_TELEGRAM_TOKEN, chat AYA_TELEGRAM_CHAT or the one of sdlc), or the bot sdlc already uses (--telegram sdlc)
  const tg = arg('telegram', process.env.AYA_TELEGRAM);
  const publicUrl = arg('public-url', process.env.AYA_PUBLIC_URL) ?? `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`;
  // a project may have a bot of its own: the owner talks to its team there, and its news go there, not to the common chat
  const bots = new ProjectBots(team, publicUrl);
  bots.start();
  try {
    // aya's own bot (the owner's key AYA_BOT_TOKEN, or AYA_TELEGRAM_TOKEN) also takes the owner's presses on approval cards
    const ownToken = team.secret('AYA_BOT_TOKEN') ?? process.env.AYA_TELEGRAM_TOKEN;
    const ownChat = process.env.AYA_TELEGRAM_CHAT ?? (tg === 'sdlc' ? TelegramTarget.sdlc().chat : null);
    if (ownToken && ownChat) { new OwnerBot(team, ownToken, ownChat, publicUrl, (id) => !bots.hasBot(id)).start(); console.log('[aya] telegram notifications: on (aya\'s own bot, with approval buttons)'); }
    else if (tg === 'sdlc') { new OwnerNotifier(team, TelegramTarget.fromSdlc(), publicUrl, 5000, { only: (id) => !bots.hasBot(id) }); console.log('[aya] telegram notifications: on (the sdlc bot)'); }
  } catch (e) { console.warn(`[aya] telegram notifications are off: ${e instanceof Error ? e.message : String(e)}`); }
  // an escalation goes to the owner's assistant (his bot in Telegram, AYA_ESCALATION_TELEGRAM), sent at once: it is
  // the owner's own helper, not a person outside, so no approval is asked
  const escTo = process.env.AYA_ESCALATION_TELEGRAM?.trim(); const tgChannel = team.gateway.channels.get('telegram');
  if (escTo && tgChannel) { team.escalation = async (text) => { await tgChannel.send({ to: escTo, text, threadId: null }); }; console.log('[aya] escalations: to the owner\'s assistant in Telegram'); }
  runtime.recover();
  team.exec.startTicker(Number(process.env.AYA_SYNC_MS ?? 5000));
  // answers people give in Slack threads: asked for only while some thread waits for one
  const replyTimer = setInterval(() => { void team.gateway.pollReplies().catch((e) => console.warn(`[aya] reply poll failed: ${e instanceof Error ? e.message : String(e)}`)); }, Number(process.env.AYA_REPLY_POLL_MS ?? 120_000));
  replyTimer.unref();
  // what people write to the owner in Slack, for the projects that asked for it: only within the watch hours
  const ownerTimer = setInterval(() => { void team.gateway.pollOwner().catch((e) => console.warn(`[aya] owner slack poll failed: ${e instanceof Error ? e.message : String(e)}`)); }, Number(process.env.AYA_REPLY_POLL_MS ?? 120_000));
  ownerTimer.unref();
  team.schedules.start();
  // the guard's daily digest for the PMs, at the time the owner set (guard.digest_at)
  team.guardDigest.start();
  // the daily review of the owner's pauses, plain code: what is due goes to the owner's chat (pause.review_at)
  team.pauseReview.start();
  // alarms: a sound on the owner's computer at a minute, played by an outside command (AYA_ALARM_COMMAND) that gets
  // {"op":"ring","sound","seconds","title","text"} on stdin; the sounds are files in AYA_SOUNDS_DIR (<home>/sounds)
  const alarmCmd = process.env.AYA_ALARM_COMMAND?.trim();
  if (alarmCmd) {
    team.alarms.dir = process.env.AYA_SOUNDS_DIR?.trim() || path.join(home, 'sounds');
    team.alarms.ringer = (r) => new Promise<void>((resolve, reject) => {
      const child = execFile(alarmCmd, [], { timeout: (r.seconds + 30) * 1000 }, (err, _out, stderr) => (err ? reject(new Error((stderr || err.message).trim().slice(0, 300))) : resolve()));
      child.stdin?.end(JSON.stringify({ op: 'ring', ...r }));
    });
    team.alarms.start();
    console.log(`[aya] alarms: on (${team.alarms.sounds().length} sounds)`);
  }
  // what the owner taught one team is taken out for every team
  team.knowledge.start(Number(process.env.AYA_LEARN_MS ?? 3_600_000));
  // project and agent memory: compressed once a day into rules, body and topic index (memory.* settings)
  team.memory.compressor = new MemoryCompressor(team, sdkCompressModel(), { defaultModel: arg('model', process.env.AYA_MODEL) ?? null });
  team.memory.compressor.start();
  // old rows go to archive.db next to the database: now, in portions, and then once a day
  const stopArchive = scheduleArchive(db);

  serve({ fetch: app.fetch, port, hostname: host }, () => {
    console.log(`[aya] data: ${home}`);
    console.log(`[aya] open: http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}/?t=${ensureToken(team)}`);
  });
  const stop = () => { team.hand?.close(); stopArchive(); team.memory.compressor?.stop(); runtime.stop(); team.exec.stopTicker(); team.schedules.stop(); team.pauseReview.stop(); team.knowledge.stop(); process.exit(0); };
  process.on('SIGINT', stop); process.on('SIGTERM', stop);
}

main().catch((e) => { console.error(e); process.exit(1); });
