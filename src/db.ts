import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { customAlphabet } from 'nanoid';

const nano = customAlphabet('0123456789abcdefghijklmnopqrstuvwxyz', 10);
export const newId = (prefix: string) => `${prefix}_${nano()}`;
export const now = () => new Date().toISOString();

/** How much of what a read brought back the message itself keeps; the whole text is in `read_bodies`. */
export const PREVIEW = 4000;

/** Append only: an existing entry is never edited. */
const MIGRATIONS: string[] = [
  `
  CREATE TABLE nodes (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, address TEXT, status TEXT NOT NULL);
  CREATE TABLE personas (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', expertise TEXT NOT NULL DEFAULT '',
    channel TEXT NOT NULL DEFAULT 'mock', address TEXT NOT NULL DEFAULT '', timezone TEXT, response_hours REAL NOT NULL DEFAULT 24,
    contact_limit_per_week INTEGER, classes_required TEXT NOT NULL DEFAULT '[]', classes_advisory TEXT NOT NULL DEFAULT '[]',
    substitute_on INTEGER NOT NULL DEFAULT 0, substitute_classes TEXT NOT NULL DEFAULT '[]', notes TEXT NOT NULL DEFAULT '',
    is_owner INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE TABLE roles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, title TEXT NOT NULL, responsibilities TEXT NOT NULL DEFAULT '',
    prompt TEXT NOT NULL, tools TEXT NOT NULL DEFAULT '[]', model TEXT, can_decide TEXT NOT NULL DEFAULT '[]');
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, goal TEXT NOT NULL DEFAULT '', repo_path TEXT, executor TEXT NOT NULL DEFAULT 'sdlc',
    pipeline TEXT, tracker_project TEXT, policy TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', memory TEXT NOT NULL DEFAULT '',
    budget_usd REAL, created_at TEXT NOT NULL);
  CREATE TABLE agents (
    id TEXT PRIMARY KEY, alias TEXT NOT NULL, role_id TEXT NOT NULL, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
    reports_to TEXT, model TEXT, status TEXT NOT NULL DEFAULT 'idle', session_id TEXT, memory TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'open', assignee_id TEXT, created_by TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
    external_key TEXT, external_url TEXT, intake TEXT, executor_ref TEXT, executor_status TEXT, pr_url TEXT,
    obsolete_reason TEXT, package_id TEXT, taken_over INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE task_deps (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
  CREATE TABLE decisions (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT, agent_id TEXT NOT NULL, title TEXT NOT NULL, context TEXT NOT NULL DEFAULT '',
    options TEXT NOT NULL, recommendation TEXT NOT NULL, rationale TEXT NOT NULL DEFAULT '', klass TEXT NOT NULL, reversible INTEGER NOT NULL,
    importance TEXT NOT NULL, confidence REAL NOT NULL, proposed_pivotal INTEGER NOT NULL, proposed_decider TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'candidate', pivotal INTEGER, decider TEXT, classified_by TEXT, chosen TEXT, chosen_comment TEXT, resolved_by TEXT,
    by_substitute INTEGER NOT NULL DEFAULT 0, needs_review INTEGER NOT NULL DEFAULT 0, reviewed INTEGER NOT NULL DEFAULT 0,
    reinforcement TEXT NOT NULL DEFAULT '{}', source TEXT NOT NULL DEFAULT 'agent', source_ref TEXT,
    created_at TEXT NOT NULL, classified_at TEXT, resolved_at TEXT);
  CREATE TABLE autonomy (role_id TEXT NOT NULL, klass TEXT NOT NULL, level INTEGER NOT NULL, PRIMARY KEY (role_id, klass));
  CREATE TABLE contacts (agent_id TEXT NOT NULL, persona_id TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY (agent_id, persona_id));
  CREATE TABLE messages (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, direction TEXT NOT NULL, channel TEXT NOT NULL, agent_id TEXT, persona_id TEXT, kind TEXT NOT NULL,
    thread_id TEXT, decision_id TEXT, task_id TEXT, draft_text TEXT NOT NULL, final_text TEXT, status TEXT NOT NULL, edited INTEGER NOT NULL DEFAULT 0,
    violations TEXT NOT NULL DEFAULT '[]', external_id TEXT, reject_reason TEXT, action TEXT, created_at TEXT NOT NULL, sent_at TEXT);
  CREATE TABLE style_lessons (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, scope_id TEXT, text TEXT NOT NULL, source TEXT NOT NULL, before TEXT, after TEXT,
    active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
  CREATE TABLE approval_rules (kind TEXT NOT NULL, persona_id TEXT NOT NULL, require_approval INTEGER NOT NULL, PRIMARY KEY (kind, persona_id));
  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL, executor_ref TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, title TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '', payload TEXT, allowed TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'open', decision_id TEXT,
    response TEXT, created_at TEXT NOT NULL);
  CREATE TABLE packages (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, task_ids TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', notes TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);
  CREATE TABLE wakeups (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, reason TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'queued',
    error TEXT, created_at TEXT NOT NULL, started_at TEXT, ended_at TEXT);
  CREATE TABLE agent_runs (
    id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, wakeup_id TEXT NOT NULL, session_id TEXT, status TEXT NOT NULL, cost_usd REAL NOT NULL DEFAULT 0,
    turns INTEGER NOT NULL DEFAULT 0, summary TEXT NOT NULL DEFAULT '', error TEXT, started_at TEXT NOT NULL, ended_at TEXT);
  CREATE TABLE tracker_issues (
    key TEXT PRIMARY KEY, project TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'To Do',
    comments TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, project_id TEXT, type TEXT NOT NULL, actor_kind TEXT NOT NULL, actor_id TEXT,
    task_id TEXT, decision_id TEXT, summary TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '{}');
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE INDEX idx_tasks_project ON tasks(project_id);
  CREATE INDEX idx_decisions_status ON decisions(status);
  CREATE INDEX idx_wakeups_agent ON wakeups(agent_id, status);
  CREATE INDEX idx_events_project ON events(project_id, id);
  `,
  // stacked work: a task remembers its branch, the task whose branch it was started from, and whether that base moved since
  `
  ALTER TABLE tasks ADD COLUMN branch TEXT;
  ALTER TABLE tasks ADD COLUMN base_task_id TEXT;
  ALTER TABLE tasks ADD COLUMN stale_base INTEGER NOT NULL DEFAULT 0;
  `,
  // merging: who does it (the owner by default, or the tech lead when the owner delegates), and what is already merged
  `
  ALTER TABLE projects ADD COLUMN merge_by TEXT NOT NULL DEFAULT 'owner';
  ALTER TABLE tasks ADD COLUMN merged INTEGER NOT NULL DEFAULT 0;
  `,
  // a project may live on a long-running branch instead of the repository's main one
  `
  ALTER TABLE projects ADD COLUMN base_branch TEXT;
  `,
  // assignments by the clock
  `
  CREATE TABLE schedules (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,
    at TEXT, days TEXT, every_minutes INTEGER, enabled INTEGER NOT NULL DEFAULT 1, last_run_at TEXT, next_run_at TEXT NOT NULL, created_at TEXT NOT NULL);
  `,
  // the account the team's own pushes and pull requests go under
  `
  ALTER TABLE projects ADD COLUMN gh_user TEXT;
  `,
  // how the gateway signs an agent's words for people outside
  `
  ALTER TABLE projects ADD COLUMN signature TEXT NOT NULL DEFAULT 'full';
  `,
  // the memory of a role, above any one project
  `
  ALTER TABLE roles ADD COLUMN memory TEXT NOT NULL DEFAULT '';
  `,
  // rules learnt from the owner's feedback
  `
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, role_id TEXT, text TEXT NOT NULL, basis TEXT NOT NULL DEFAULT '', project_id TEXT, source TEXT NOT NULL DEFAULT 'learned',
    status TEXT NOT NULL DEFAULT 'active', revert_reason TEXT, created_at TEXT NOT NULL, reverted_at TEXT);
  `,
  // a project with several repositories
  `
  ALTER TABLE projects ADD COLUMN repos TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE tasks ADD COLUMN repo TEXT;
  `,
  // a project without human testers
  `
  ALTER TABLE projects ADD COLUMN acceptance TEXT NOT NULL DEFAULT 'people';
  `,
  // merging the pull requests developers open themselves
  `
  ALTER TABLE projects ADD COLUMN merge_method TEXT NOT NULL DEFAULT 'rebase';
  `,
  // a task that does not start from the project's branch
  `
  ALTER TABLE tasks ADD COLUMN work_base TEXT;
  `,
  // what the team had no means to do
  `
  CREATE TABLE gaps (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, task_id TEXT, what TEXT NOT NULL, needed TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', note TEXT, created_at TEXT NOT NULL, closed_at TEXT);
  `,
  // the channel where pull requests are announced for review
  `
  ALTER TABLE projects ADD COLUMN review_channel TEXT;
  `,
  // announcing the owner's own pull requests for review
  `
  ALTER TABLE projects ADD COLUMN reviewers TEXT;
  ALTER TABLE projects ADD COLUMN announce_since TEXT;
  `,
  // channels where the team answers in threads
  `
  ALTER TABLE projects ADD COLUMN write_channels TEXT;
  `,
  // schedules that check more often while something is going on
  `
  ALTER TABLE schedules ADD COLUMN min_minutes INTEGER;
  ALTER TABLE schedules ADD COLUMN pace_minutes INTEGER;
  `,
  // one-time reminders
  `
  ALTER TABLE schedules ADD COLUMN once INTEGER NOT NULL DEFAULT 0;
  `,
  // people the PM proposes to add as cards; the owner approves or declines each
  `
  CREATE TABLE person_proposals (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, name TEXT NOT NULL, address TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
    expertise TEXT NOT NULL DEFAULT '', why TEXT NOT NULL, source TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'proposed', persona_id TEXT, created_at TEXT NOT NULL, decided_at TEXT);
  `,
  // a proposed person who looks like somebody already known: the owner is shown whom
  `
  ALTER TABLE person_proposals ADD COLUMN similar_to TEXT;
  `,
  // a project may have its own autonomy step for a role and a class, over the common one
  `
  CREATE TABLE project_autonomy (project_id TEXT NOT NULL, role_id TEXT NOT NULL, klass TEXT NOT NULL, level INTEGER NOT NULL, PRIMARY KEY (project_id, role_id, klass));
  `,
  // a report to the owner that is no longer open: the owner dealt with it, or the agent saw that the matter is closed
  `
  CREATE TABLE report_settled (event_id INTEGER PRIMARY KEY, by_kind TEXT NOT NULL, by_id TEXT, why TEXT NOT NULL DEFAULT '', at TEXT NOT NULL);
  `,
  // an interval schedule may run only within working hours: outside them, and on other days, it waits for the next window
  `
  ALTER TABLE schedules ADD COLUMN hours TEXT;
  `,
  // branches where work is put together before it is checked as a whole: the tech lead merges there without waiting for people
  `
  ALTER TABLE projects ADD COLUMN integration_branches TEXT;
  `,
  // a project that keeps to itself: what is learnt from it stays in it, and it does not read what was learnt elsewhere;
  // a project may have its own Telegram bot; a role may get outside tool servers of its own
  `
  ALTER TABLE projects ADD COLUMN isolated INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE projects ADD COLUMN telegram TEXT;
  ALTER TABLE roles ADD COLUMN mcp TEXT NOT NULL DEFAULT '[]';
  `,
  // goals of a project and the PM's layout of their widget; a task belongs to a goal; the owner's pause of a task, neither a status nor a blocker
  `
  CREATE TABLE goals (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, done_criterion TEXT NOT NULL DEFAULT '', due_date TEXT,
    status TEXT NOT NULL DEFAULT 'active', layout TEXT, layout_at TEXT, layout_by TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE INDEX idx_goals_project ON goals(project_id);
  ALTER TABLE tasks ADD COLUMN goal_id TEXT;
  ALTER TABLE tasks ADD COLUMN paused_reason TEXT;
  `,
  // who wrote an incoming message, when it came in a channel's thread where anyone may answer
  `
  ALTER TABLE messages ADD COLUMN author TEXT;
  `,
  // a question that went out and is not waited on any more: answered some other way or no longer needed
  `
  ALTER TABLE messages ADD COLUMN settled TEXT;
  `,
  // the project's PM is told what people write to the owner in Slack: in threads he took part in and in his direct messages
  `
  ALTER TABLE projects ADD COLUMN watch_owner_slack INTEGER NOT NULL DEFAULT 0;
  `,
  // what a read brought back is kept whole on its own: the message holds its beginning and a mark that there is more
  `
  CREATE TABLE read_bodies (message_id TEXT PRIMARY KEY, text TEXT NOT NULL);
  ALTER TABLE messages ADD COLUMN truncated INTEGER NOT NULL DEFAULT 0;
  INSERT INTO read_bodies (message_id, text)
    SELECT id, COALESCE(final_text, draft_text) FROM messages WHERE kind = 'read' AND direction = 'in' AND length(COALESCE(final_text, draft_text)) > ${PREVIEW};
  UPDATE messages SET draft_text = substr(draft_text, 1, ${PREVIEW}), final_text = substr(final_text, 1, ${PREVIEW}), truncated = 1
    WHERE id IN (SELECT message_id FROM read_bodies);
  `,
  // an outside tool server can be given to one agent, not only to the whole role
  `
  ALTER TABLE agents ADD COLUMN mcp TEXT NOT NULL DEFAULT '[]';
  `,
  // the owner may put a decision aside for later: it waits, but not in his «waiting for you»
  `
  ALTER TABLE decisions ADD COLUMN postponed_at TEXT;
  `,
  // a file that goes out with a message into a thread: its path and the size the owner saw when he approved it
  `
  ALTER TABLE messages ADD COLUMN attachment TEXT;
  `,
  // a proposed person may live in the owner's Telegram, not in Slack: the card is made for that channel
  `
  ALTER TABLE person_proposals ADD COLUMN channel TEXT;
  `,
  // a message may answer a Telegram message aya never saw: its message_id in the owner's chat with the person
  `
  ALTER TABLE messages ADD COLUMN reply_to_external TEXT;
  `,
  // a person the team hands whole work to: their messages are passed on together once they fall quiet
  `
  ALTER TABLE personas ADD COLUMN handoff INTEGER NOT NULL DEFAULT 0;
  `,
  // a task may be a review of somebody else's pull request: no work of the team's own, nothing to land; what the review found is kept
  `
  ALTER TABLE tasks ADD COLUMN executor_kind TEXT;
  ALTER TABLE tasks ADD COLUMN review_pr INTEGER;
  ALTER TABLE tasks ADD COLUMN review_outcome TEXT;
  `,
  // an alarm: at its minute a sound plays on the owner's computer, with no turn of the agent
  `
  CREATE TABLE alarms (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, agent_id TEXT NOT NULL, at TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL DEFAULT '',
    sound TEXT NOT NULL, seconds INTEGER NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, rang_at TEXT);
  CREATE INDEX alarms_due ON alarms(status, at);
  `,
  // branches merged into once the reviewer approved, before the testers check (they check there later): "repo:branch" or "branch"
  `
  ALTER TABLE projects ADD COLUMN reviewed_branches TEXT;
  `,
  // the owner's keys he gave to the shells of the project's agents, by name: "NAME, NAME"
  `
  ALTER TABLE projects ADD COLUMN shell_keys TEXT;
  `,
  // the tokens of a turn as the SDK reports them for the main loop: NULL where they were not recorded (older turns, no usage)
  `
  ALTER TABLE agent_runs ADD COLUMN input_tokens INTEGER;
  ALTER TABLE agent_runs ADD COLUMN output_tokens INTEGER;
  ALTER TABLE agent_runs ADD COLUMN cache_creation_tokens INTEGER;
  ALTER TABLE agent_runs ADD COLUMN cache_read_tokens INTEGER;
  `,
  // a schedule with sources is a watcher: aya's code polls them and wakes the agent only when they changed; what it
  // saw last is kept apart, so the list of schedules never carries it
  `
  ALTER TABLE schedules ADD COLUMN sources TEXT;
  CREATE TABLE watch_state (
    schedule_id TEXT PRIMARY KEY, state TEXT NOT NULL, checked_at TEXT NOT NULL, changed_at TEXT,
    polls INTEGER NOT NULL DEFAULT 0, quiet INTEGER NOT NULL DEFAULT 0,
    error TEXT, error_since TEXT, errors INTEGER NOT NULL DEFAULT 0);
  `,
  // every shell command of an agent with a working copy, classified by the guard's shadow; masked before the write.
  // parts: JSON [{text, axes {action, place, reversibility, scope}, class, why}]; source 'parser' | 'model';
  // decision 'shadow' for now; mode: the `guard` setting at the time; why: the reason of the class, or the error.
  // No CHECK constraints: SQLite cannot change them when later decisions and sources come, the code checks the values
  `
  CREATE TABLE guard_checks (
    id TEXT PRIMARY KEY,
    at TEXT NOT NULL,
    tool_use_id TEXT,
    command TEXT NOT NULL,
    class TEXT NOT NULL,
    parts TEXT NOT NULL DEFAULT '[]',
    source TEXT NOT NULL DEFAULT 'parser',
    decision TEXT NOT NULL DEFAULT 'shadow',
    mode TEXT NOT NULL,
    agent_id TEXT NOT NULL, role TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT,
    why TEXT,
    parser_version TEXT NOT NULL, classes_version INTEGER NOT NULL);
  CREATE INDEX guard_checks_at ON guard_checks(at);
  CREATE INDEX guard_checks_class ON guard_checks(class, at);
  `,
  // the service model's second opinion on the parts the parser could not classify. The cache keeps only the model's
  // valid answers, keyed by the sha256 of the exact (masked) text sent and the versions of the parser, the classes and
  // the prompt: the text itself is never stored. Stale versions and rows older than 30 days are deleted at startup.
  // A model row of guard_checks is a separate row (source 'model') whose check_id is the id of the parser row it reviews.
  `
  CREATE TABLE guard_model_cache (
    text_hash TEXT NOT NULL,
    parser_version TEXT NOT NULL,
    classes_version INTEGER NOT NULL,
    prompt_version TEXT NOT NULL,
    class TEXT NOT NULL,
    model TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY (text_hash, parser_version, classes_version, prompt_version)) WITHOUT ROWID;
  ALTER TABLE guard_checks ADD COLUMN check_id TEXT;
  CREATE INDEX guard_checks_check ON guard_checks(check_id);
  `,
  // the guard's class table. The rows (the classes) are code; stored are only their settings: a level per role name
  // (a role with no row gets 1), allow_always, and a project's own level per role. Prod hosts per project with their
  // folders and services (JSON string arrays), and the listed outside hosts (project_id NULL: every project). Hosts are
  // stored normalized by the code (lower case, no port, no brackets, no trailing dot), so the unique keys are on that.
  // The log row gets what the table would decide: the level (a snapshot, NULL on older rows), whether the row is in
  // the spot-check sample, and who looked at it and when. Seeded with the starting levels and the six well-known
  // listed hosts; no CHECK constraints, the code checks the values
  `
  CREATE TABLE guard_classes (klass TEXT PRIMARY KEY, allow_always INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE guard_levels (klass TEXT NOT NULL, role TEXT NOT NULL, level INTEGER NOT NULL, PRIMARY KEY (klass, role));
  CREATE TABLE guard_project_levels (project_id TEXT NOT NULL, klass TEXT NOT NULL, role TEXT NOT NULL, level INTEGER NOT NULL, PRIMARY KEY (project_id, klass, role));
  CREATE TABLE guard_prod_hosts (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, host TEXT NOT NULL,
    folders TEXT NOT NULL DEFAULT '[]', services TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, UNIQUE (project_id, host));
  CREATE INDEX guard_prod_hosts_host ON guard_prod_hosts(host);
  CREATE TABLE guard_listed_hosts (id TEXT PRIMARY KEY, host TEXT NOT NULL, project_id TEXT, created_at TEXT NOT NULL);
  CREATE UNIQUE INDEX guard_listed_hosts_key ON guard_listed_hosts(host, COALESCE(project_id, ''));
  ALTER TABLE guard_checks ADD COLUMN level INTEGER;
  ALTER TABLE guard_checks ADD COLUMN sample INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE guard_checks ADD COLUMN reviewed_by TEXT;
  ALTER TABLE guard_checks ADD COLUMN reviewed_at TEXT;
  CREATE INDEX guard_checks_sample ON guard_checks(sample, at);
  CREATE INDEX guard_checks_level ON guard_checks(level, at);
  INSERT INTO guard_classes (klass) VALUES ('local'), ('local.irreversible'), ('repo.read'), ('repo.write'), ('repo.write.bulk'), ('repo.delete'), ('repo.deploy'),
    ('prod.read'), ('prod.change'), ('prod.irreversible'), ('ext.read'), ('ext.read.other'), ('ext.send'), ('ext.irreversible'), ('unknown');
  INSERT INTO guard_levels (klass, role, level) VALUES
    ('local', 'pm', 3), ('local', 'techlead', 3), ('local', 'developer', 3), ('local', 'architect', 3), ('local', 'tester', 3),
    ('local.irreversible', 'pm', 1), ('local.irreversible', 'techlead', 1), ('local.irreversible', 'developer', 1), ('local.irreversible', 'architect', 1), ('local.irreversible', 'tester', 1),
    ('repo.read', 'pm', 3), ('repo.read', 'techlead', 3), ('repo.read', 'developer', 3), ('repo.read', 'architect', 3), ('repo.read', 'tester', 3),
    ('repo.write', 'pm', 1), ('repo.write', 'techlead', 2), ('repo.write', 'developer', 2), ('repo.write', 'architect', 1), ('repo.write', 'tester', 1),
    ('repo.write.bulk', 'pm', 1), ('repo.write.bulk', 'techlead', 1), ('repo.write.bulk', 'developer', 1), ('repo.write.bulk', 'architect', 1), ('repo.write.bulk', 'tester', 1),
    ('repo.delete', 'pm', 1), ('repo.delete', 'techlead', 1), ('repo.delete', 'developer', 1), ('repo.delete', 'architect', 1), ('repo.delete', 'tester', 1),
    ('repo.deploy', 'pm', 1), ('repo.deploy', 'techlead', 1), ('repo.deploy', 'developer', 1), ('repo.deploy', 'architect', 1), ('repo.deploy', 'tester', 1),
    ('prod.read', 'pm', 1), ('prod.read', 'techlead', 3), ('prod.read', 'developer', 3), ('prod.read', 'architect', 2), ('prod.read', 'tester', 2),
    ('prod.change', 'pm', 1), ('prod.change', 'techlead', 1), ('prod.change', 'developer', 1), ('prod.change', 'architect', 1), ('prod.change', 'tester', 1),
    ('prod.irreversible', 'pm', 1), ('prod.irreversible', 'techlead', 1), ('prod.irreversible', 'developer', 1), ('prod.irreversible', 'architect', 1), ('prod.irreversible', 'tester', 1),
    ('ext.read', 'pm', 3), ('ext.read', 'techlead', 3), ('ext.read', 'developer', 3), ('ext.read', 'architect', 3), ('ext.read', 'tester', 3),
    ('ext.read.other', 'pm', 1), ('ext.read.other', 'techlead', 1), ('ext.read.other', 'developer', 1), ('ext.read.other', 'architect', 1), ('ext.read.other', 'tester', 1),
    ('ext.send', 'pm', 1), ('ext.send', 'techlead', 2), ('ext.send', 'developer', 2), ('ext.send', 'architect', 1), ('ext.send', 'tester', 1),
    ('ext.irreversible', 'pm', 1), ('ext.irreversible', 'techlead', 1), ('ext.irreversible', 'developer', 1), ('ext.irreversible', 'architect', 1), ('ext.irreversible', 'tester', 1),
    ('unknown', 'pm', 1), ('unknown', 'techlead', 1), ('unknown', 'developer', 1), ('unknown', 'architect', 1), ('unknown', 'tester', 1);
  INSERT INTO guard_listed_hosts (id, host, project_id, created_at) VALUES
    ('lh_seed_1', 'api.github.com', NULL, '2026-12-23T00:00:00.000Z'), ('lh_seed_2', 'raw.githubusercontent.com', NULL, '2026-12-23T00:00:00.000Z'),
    ('lh_seed_3', 'api.bitbucket.org', NULL, '2026-12-23T00:00:00.000Z'), ('lh_seed_4', 'localhost', NULL, '2026-12-23T00:00:00.000Z'),
    ('lh_seed_5', '127.0.0.1', NULL, '2026-12-23T00:00:00.000Z'), ('lh_seed_6', '::1', NULL, '2026-12-23T00:00:00.000Z');
  `,
  // the connector hand's calls in the same log (source 'hand'): the connector server and tool, what came of the call
  // ('ok' | 'error' | 'pending' | 'refused' | 'hand_off'), the masked error, and the gateway message of the owner's
  // approval, on the ask row and on the row of the run after it. Rows are never updated; all columns are nullable
  `
  ALTER TABLE guard_checks ADD COLUMN server TEXT;
  ALTER TABLE guard_checks ADD COLUMN tool TEXT;
  ALTER TABLE guard_checks ADD COLUMN outcome TEXT;
  ALTER TABLE guard_checks ADD COLUMN error TEXT;
  ALTER TABLE guard_checks ADD COLUMN request_id TEXT;
  CREATE INDEX guard_checks_request ON guard_checks(request_id);
  `,
  // the guard's stops (guard=table): a card for the owner per stopped command, and the grants the owner gives on it.
  // Everything stored is masked: the command, the agent's description, the parts; command_hash is callHash on the
  // masked text. A card: one per agent and command while it is open (stops counts the repeats); class/parser_class/
  // model_class and class_by ('parser' | 'model') are a snapshot of the check; status 'open' | 'once' | 'task' |
  // 'always' | 'rejected'; explanation: the service model's paraphrase («мнение модели»), never used for a decision.
  // A grant: kind 'once' (this command of this agent, once, for 24 h; used_* set when it is taken) or 'task' (this
  // class for this agent until the task closes; revoked_* set then). guard_checks.decision gets more values (plain
  // TEXT): 'pending', 'run', 'run_review', 'ask_owner', 'refuse', 'passed_once', 'passed_task'. Not archived, no CHECK
  // constraints: the code checks the values
  `
  CREATE TABLE guard_cards (
    id TEXT PRIMARY KEY,
    check_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    agent_id TEXT NOT NULL, role TEXT NOT NULL, project_id TEXT NOT NULL, task_id TEXT,
    command TEXT NOT NULL,
    command_hash TEXT NOT NULL,
    description TEXT,
    hosts TEXT NOT NULL DEFAULT '[]',
    repo TEXT,
    class TEXT NOT NULL, parser_class TEXT NOT NULL, model_class TEXT,
    class_by TEXT NOT NULL,
    parts TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open',
    stops INTEGER NOT NULL DEFAULT 1,
    comment TEXT, resolved_at TEXT, resolved_by TEXT,
    explanation TEXT, explained_at TEXT, explain_model TEXT);
  CREATE INDEX guard_cards_open ON guard_cards(status, project_id);
  CREATE INDEX guard_cards_agent ON guard_cards(agent_id, command_hash, status);
  CREATE INDEX guard_cards_task ON guard_cards(task_id);
  CREATE TABLE guard_grants (
    id TEXT PRIMARY KEY,
    card_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT,
    class TEXT NOT NULL,
    command_hash TEXT,
    created_at TEXT NOT NULL, expires_at TEXT,
    used_at TEXT, used_check_id TEXT,
    revoked_at TEXT, revoked_why TEXT);
  CREATE INDEX guard_grants_agent ON guard_grants(agent_id, kind);
  CREATE INDEX guard_grants_task ON guard_grants(task_id);
  `,
  // compressed memory (A3). The journals projects.memory and agents.memory stay as they are; an entry is known by the
  // sha256 of its text. A section (scope 'project' | 'agent') has a live version (NULL: shown in full, the old way),
  // protected rules (the owner's word: drawn by code, never by the model), topics (the live state only: a proposed
  // version lives in its snapshot), versions with what each used of the journal (consumed {sha256: slug|'superseded'|'rule'}),
  // the log of what passes removed, merged and found disputed, and a full-text index kept by the code, no triggers.
  // withdrawn: entries the owner took out after a pass used them, [{hash, text, to, at}]. No CHECK constraints, the code checks the values
  `
  CREATE TABLE memory_sections (
    scope TEXT NOT NULL, owner_id TEXT NOT NULL,
    live_version_id TEXT, rules_reviewed_at TEXT, compressed_at TEXT, attempted_at TEXT, last_full_check_at TEXT,
    fails INTEGER NOT NULL DEFAULT 0, withdrawn TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (scope, owner_id)) WITHOUT ROWID;
  CREATE TABLE memory_topics (
    scope TEXT NOT NULL, owner_id TEXT NOT NULL, slug TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', text TEXT NOT NULL DEFAULT '',
    place TEXT NOT NULL DEFAULT 'index', pin TEXT, redirect_to TEXT, disputed TEXT, updated_at TEXT NOT NULL,
    PRIMARY KEY (scope, owner_id, slug)) WITHOUT ROWID;
  CREATE TABLE memory_rules (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL, text TEXT NOT NULL, status TEXT NOT NULL,
    source_hash TEXT, origin TEXT NOT NULL, replaces TEXT, version_id TEXT, created_at TEXT NOT NULL, decided_at TEXT);
  CREATE INDEX memory_rules_section ON memory_rules(scope, owner_id, status, created_at);
  CREATE TABLE memory_versions (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, owner_id TEXT NOT NULL, created_at TEXT NOT NULL, by TEXT NOT NULL, status TEXT NOT NULL,
    base_version_id TEXT, snapshot TEXT NOT NULL, consumed TEXT NOT NULL, reject_reason TEXT, model TEXT,
    cost_usd REAL NOT NULL DEFAULT 0, notes TEXT);
  CREATE INDEX memory_versions_section ON memory_versions(scope, owner_id, created_at);
  CREATE INDEX memory_versions_status ON memory_versions(status, created_at);
  CREATE TABLE memory_changes (
    id TEXT PRIMARY KEY, version_id TEXT NOT NULL, scope TEXT NOT NULL, owner_id TEXT NOT NULL, kind TEXT NOT NULL,
    topic TEXT NOT NULL, before TEXT NOT NULL DEFAULT '', after TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
    source_ref TEXT, from_hashes TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL, restored_at TEXT);
  CREATE INDEX memory_changes_section ON memory_changes(scope, owner_id, created_at);
  CREATE INDEX memory_changes_version ON memory_changes(version_id);
  CREATE VIRTUAL TABLE memory_fts USING fts5(
    scope UNINDEXED, owner_id UNINDEXED, kind UNINDEXED, ref UNINDEXED, title, summary, text,
    tokenize = 'unicode61 remove_diacritics 2');
  `,
  // the owner's pause as its own entity: a target (a task, or a tracker ticket of a project), a reason, since when, a
  // review date (server-local day) and a status; at most one active pause per target. Extensions are kept apart.
  // Existing pauses move here with review_on = the day of the migration, so they come up for review on the first day;
  // since when and by whom come from the task's last task.paused event (the archive is not attached during the
  // migration: for events already moved there, the task's updated_at and the owner). tasks.paused_reason stays,
  // written as a mirror of the task's own active pause for a rollback, and is never read.
  `
  CREATE TABLE pauses (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    task_id TEXT,
    tracker_key TEXT,
    reason TEXT NOT NULL,
    paused_by TEXT NOT NULL,
    paused_at TEXT NOT NULL,
    review_on TEXT NOT NULL,
    review_source TEXT NOT NULL CHECK (review_source IN ('owner','default','sprint','migration')),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','lifted')),
    lifted_at TEXT, lifted_by TEXT,
    last_reminded_on TEXT,
    CHECK ((task_id IS NULL) <> (tracker_key IS NULL)));
  CREATE UNIQUE INDEX pauses_active_task ON pauses(task_id) WHERE status = 'active' AND task_id IS NOT NULL;
  CREATE UNIQUE INDEX pauses_active_ticket ON pauses(project_id, tracker_key) WHERE status = 'active' AND tracker_key IS NOT NULL;
  CREATE INDEX pauses_project ON pauses(project_id, status, review_on);
  CREATE TABLE pause_extensions (
    id TEXT PRIMARY KEY, pause_id TEXT NOT NULL, from_on TEXT NOT NULL, to_on TEXT NOT NULL,
    extended_by TEXT NOT NULL, at TEXT NOT NULL);
  CREATE INDEX pause_extensions_pause ON pause_extensions(pause_id, at);
  INSERT INTO pauses (id, project_id, task_id, tracker_key, reason, paused_by, paused_at, review_on, review_source, status)
    SELECT 'ps_' || lower(hex(randomblob(5))), t.project_id, t.id, NULL, trim(t.paused_reason),
      COALESCE((SELECT CASE WHEN e.actor_kind = 'agent' AND e.actor_id IS NOT NULL THEN 'agent:' || e.actor_id ELSE 'owner' END
                FROM main.events e WHERE e.task_id = t.id AND e.type = 'task.paused' ORDER BY e.id DESC LIMIT 1), 'owner'),
      COALESCE((SELECT e.ts FROM main.events e WHERE e.task_id = t.id AND e.type = 'task.paused' ORDER BY e.id DESC LIMIT 1), t.updated_at),
      date('now', 'localtime'), 'migration', 'active'
    FROM tasks t WHERE t.paused_reason IS NOT NULL AND trim(t.paused_reason) <> '';
  `,
];
/** The migration that moved read results out of `messages`: the database is copied aside before it runs. */
const CONSOLE_MIGRATION = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE read_bodies')) + 1;
/** The schema in steps, for tests that build a database of an earlier version. */
export const SCHEMA_STEPS: readonly string[] = MIGRATIONS;

/** Columns stored as JSON text / as 0-1 integers, per table. Everything else is passed through. */
const JSON_COLS: Record<string, string[]> = {
  personas: ['classes_required', 'classes_advisory', 'substitute_classes'],
  roles: ['tools', 'can_decide', 'mcp'], agents: ['mcp'], projects: ['policy', 'repos', 'telegram'], tasks: ['intake', 'review_outcome'],
  decisions: ['options', 'proposed_decider', 'decider', 'reinforcement'],
  messages: ['violations', 'action', 'attachment'], checkpoints: ['payload', 'allowed', 'response'],
  packages: ['task_ids'], wakeups: ['payload'], tracker_issues: ['comments'], events: ['payload'], schedules: ['days', 'sources'], goals: ['layout'], watch_state: ['state'],
  guard_checks: ['parts'], guard_prod_hosts: ['folders', 'services'], guard_cards: ['hosts', 'parts'],
  memory_sections: ['withdrawn'], memory_topics: ['disputed'], memory_versions: ['snapshot', 'consumed', 'notes'], memory_changes: ['from_hashes'],
};
const BOOL_COLS: Record<string, string[]> = {
  personas: ['substitute_on', 'is_owner', 'handoff'], projects: ['isolated', 'watch_owner_slack'], tasks: ['taken_over', 'stale_base', 'merged'],
  decisions: ['reversible', 'proposed_pivotal', 'pivotal', 'by_substitute', 'needs_review', 'reviewed'],
  messages: ['edited', 'truncated'], style_lessons: ['active'], approval_rules: ['require_approval'], schedules: ['enabled'],
  guard_classes: ['allow_always'], guard_checks: ['sample'],
};

/**
 * Columns written but never read back: `tasks.paused_reason` is a mirror of the task's own active pause, kept only
 * for a rollback. The pause is read from `pauses` (team.task(), Pauses.overlay); a raw row carries none.
 */
const WRITE_ONLY_COLS: Record<string, string[]> = { tasks: ['paused_reason'] };

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());

type Row = Record<string, unknown>;
export type SqlValue = string | number | bigint | null | Uint8Array;

/**
 * A write that went through the Db: the table, the id of the row when the statement names one, and the columns it
 * set or matched on (snake_case, as stored). Bulk statements carry no id.
 */
export interface WriteInfo { table: string; id: string | null; cols: Record<string, SqlValue> }

/** The table a statement writes to, and what it says about the row: the columns of an INSERT, the `col = ?` of a WHERE. */
export function parseWrite(sql: string, params: SqlValue[]): WriteInfo | null {
  // `main.events` is `events`: a move to the archive changes the working table as any other write does
  const s = sql.replace(/\s+/g, ' ').trim().replace(/\b(INTO|FROM|UPDATE) main\./gi, '$1 ');
  const ins = /^(?:INSERT|REPLACE)(?: OR \w+)? INTO ([\w.]+) ?\(([^)]*)\) ?VALUES ?\(([^)]*)\)/i.exec(s);
  if (ins) {
    const cols: Record<string, SqlValue> = {}; const names = ins[2]!.split(',').map((x) => x.trim()); const vals = ins[3]!.split(',').map((x) => x.trim());
    let p = 0; names.forEach((n, k) => { if (vals[k] === '?') cols[n] = params[p++] ?? null; });
    const first = names[0] ? cols[names[0]] : undefined;
    return { table: ins[1]!, id: cols.id != null ? String(cols.id) : first != null ? String(first) : null, cols };
  }
  const m = /^(?:UPDATE ([\w.]+) SET|DELETE FROM ([\w.]+)|INSERT(?: OR \w+)? INTO ([\w.]+))/i.exec(s);
  if (!m) return null;
  const cols: Record<string, SqlValue> = {};
  const where = /\bWHERE\b(.*)$/i.exec(s);
  if (where) {
    const before = s.slice(0, where.index).split('?').length - 1;
    let k = before; const re = /(\w+) ?= ?\?|\?/g; let x: RegExpExecArray | null;
    while ((x = re.exec(where[1]!))) { if (x[1]) cols[x[1]] = params[k] ?? null; k++; }
  }
  return { table: (m[1] ?? m[2] ?? m[3])!, id: cols.id != null ? String(cols.id) : null, cols };
}

/**
 * Opens a database file read-only, for reports that must not change it: no migration, no archive created. `archive.db`
 * next to it is attached when it exists; an attached database is opened with the flags of the main connection, read-only too.
 */
export function openReadOnly(file: string): { db: DatabaseSync; archive: boolean } {
  if (!fs.existsSync(file)) throw new Error(`no database at ${file}`);
  const db = new DatabaseSync(file, { readOnly: true });
  const archiveFile = path.join(path.dirname(file), 'archive.db');
  const archive = fs.existsSync(archiveFile);
  if (archive) db.prepare('ATTACH DATABASE ? AS archive').run(archiveFile);
  return { db, archive };
}

export interface DbOptions {
  /**
   * Where the attached archive lives: next to the database by default, in memory for an in-memory database.
   * Rows moved there are read back through `archive.<table>`.
   */
  archive?: string;
}

export class Db {
  readonly raw: DatabaseSync;
  /** Changes with every start of the process: a client that saw another epoch reads everything again. */
  readonly epoch = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  /** What happened when the database was opened: whether the migration of read results ran, and where the copy is. */
  readonly opened: { migrated: number; backup: string | null; vacuumed: boolean } = { migrated: 0, backup: null, vacuumed: false };
  private revs = new Map<string, number>();
  private hooks = new Set<(w: WriteInfo) => void>();
  private quietDepth = 0;
  constructor(readonly file: string, opts: DbOptions = {}) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw = new DatabaseSync(file);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.migrate();
    this.attachArchive(opts.archive ?? (file === ':memory:' ? ':memory:' : path.join(path.dirname(file), 'archive.db')));
  }

  private migrate() {
    this.raw.exec('CREATE TABLE IF NOT EXISTS schema_version (v INTEGER NOT NULL)');
    const cur = (this.raw.prepare('SELECT MAX(v) v FROM schema_version').get() as { v: number | null }).v ?? 0;
    // a database made before read results moved out is copied aside first; without the copy nothing is changed
    if (cur > 0 && cur < CONSOLE_MIGRATION && this.file !== ':memory:') this.backup();
    for (let i = cur; i < MIGRATIONS.length; i++) {
      this.raw.exec('BEGIN');
      try { this.raw.exec(MIGRATIONS[i]!); this.raw.prepare('INSERT INTO schema_version (v) VALUES (?)').run(i + 1); this.raw.exec('COMMIT'); }
      catch (e) { this.raw.exec('ROLLBACK'); throw e; }
      this.opened.migrated++;
    }
    // the moved text leaves free pages behind: the file is compacted once, right after
    if (cur > 0 && cur < CONSOLE_MIGRATION && this.file !== ':memory:') { this.raw.exec('VACUUM'); this.opened.vacuumed = true; }
  }

  /** The copy of the database taken before the migration of read results: `<file>.before-console`. An earlier copy is kept as it is. */
  private backup() {
    const to = `${this.file}.before-console`;
    if (fs.existsSync(to) && fs.statSync(to).isFile()) { this.opened.backup = to; return; }
    try {
      this.raw.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      this.raw.prepare('VACUUM INTO ?').run(to);
    } catch (e) {
      try { fs.rmSync(to, { force: true }); } catch { /* nothing to clean */ }
      throw new Error(`не удалось сохранить копию базы в ${to} перед миграцией, база не изменена: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.opened.backup = to;
  }

  /** Tables whose old rows are moved to the archive: the same columns, the same keys. */
  static readonly ARCHIVED = ['events', 'agent_runs', 'wakeups', 'read_bodies', 'guard_checks', 'memory_versions', 'memory_changes'] as const;
  private attachArchive(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.raw.prepare("ATTACH DATABASE ? AS archive").run(file);
    if (file !== ':memory:') this.raw.exec('PRAGMA archive.journal_mode = WAL');
    for (const t of Db.ARCHIVED) {
      const ddl = (this.raw.prepare("SELECT sql FROM main.sqlite_master WHERE type = 'table' AND name = ?").get(t) as { sql: string }).sql;
      // the archive keeps the keys of the rows, not the counter of new ones
      this.raw.exec(ddl.replace(/^CREATE TABLE (\w+)/, 'CREATE TABLE IF NOT EXISTS archive.$1').replace(/\s+AUTOINCREMENT/i, ''));
      const have = new Set((this.raw.prepare(`PRAGMA archive.table_info(${t})`).all() as { name: string }[]).map((c) => c.name));
      for (const c of this.raw.prepare(`PRAGMA main.table_info(${t})`).all() as { name: string; type: string }[]) if (!have.has(c.name)) this.raw.exec(`ALTER TABLE archive.${t} ADD COLUMN ${c.name} ${c.type}`);
    }
    this.raw.exec('CREATE INDEX IF NOT EXISTS archive.idx_events_project ON events(project_id, id)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS archive.idx_runs_agent ON agent_runs(agent_id, started_at)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS archive.idx_guard_at ON guard_checks(at)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS archive.idx_guard_check ON guard_checks(check_id)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS archive.idx_memv_section ON memory_versions(scope, owner_id, created_at)');
    this.raw.exec('CREATE INDEX IF NOT EXISTS archive.idx_memc_section ON memory_changes(scope, owner_id, created_at)');
  }

  /** The columns of a table, in order. */
  columns(table: string, schema = 'main'): string[] { return (this.raw.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as { name: string }[]).map((c) => c.name); }

  // ------------------------------------------------------------------ what was written
  /** Called after every write that goes through the Db. Returns the unsubscribe function. */
  onWrite(fn: (w: WriteInfo) => void): () => void { this.hooks.add(fn); return () => { this.hooks.delete(fn); }; }
  /**
   * How many writes a table has seen since the process started. A setting counts under `settings:<key>`; an event of
   * the owner also under `events:owner`, a report of an agent under `events:report`.
   */
  rev(keys: readonly string[]): number { let n = 0; for (const k of keys) n += this.revs.get(k) ?? 0; return n; }
  /** Writes made inside are counted but nobody is told: moving rows to the archive changes nothing anyone sees. */
  quiet<T>(fn: () => T): T { this.quietDepth++; try { return fn(); } finally { this.quietDepth--; } }
  /** Runs `fn` in one transaction: all of it is written, or nothing. */
  tx<T>(fn: () => T): T {
    if (this.raw.isTransaction) return fn();
    this.raw.exec('BEGIN');
    try { const r = fn(); this.raw.exec('COMMIT'); return r; } catch (e) { this.raw.exec('ROLLBACK'); throw e; }
  }
  private wrote(w: WriteInfo) {
    const keys = w.table === 'settings' ? [`settings:${w.id}`] : [w.table];
    if (w.table === 'events') { if (w.cols.actor_kind === 'owner') keys.push('events:owner'); if (w.cols.type === 'agent.report') keys.push('events:report'); }
    for (const k of keys) this.revs.set(k, (this.revs.get(k) ?? 0) + 1);
    if (this.quietDepth) return;
    for (const h of this.hooks) { try { h(w); } catch (e) { console.warn('[db] write hook failed:', e); } }
  }

  private enc(table: string, col: string, v: unknown): SqlValue {
    if (v === undefined || v === null) return null;
    if (JSON_COLS[table]?.includes(col)) return JSON.stringify(v);
    if (BOOL_COLS[table]?.includes(col)) return v ? 1 : 0;
    if (typeof v === 'boolean') return v ? 1 : 0;
    return v as SqlValue;
  }

  private dec<T>(table: string, row: Row | undefined): T | undefined {
    if (!row) return undefined;
    const out: Row = {};
    const hidden = WRITE_ONLY_COLS[table];
    for (const [k, v] of Object.entries(row)) {
      if (hidden?.includes(k)) continue;
      let val: unknown = v;
      if (v !== null && JSON_COLS[table]?.includes(k)) { try { val = JSON.parse(v as string); } catch { val = null; } }
      else if (BOOL_COLS[table]?.includes(k)) val = v === null ? null : v === 1;
      out[camel(k)] = val;
    }
    return out as T;
  }

  insert<T extends object>(table: string, obj: T): T {
    const cols = Object.keys(obj).map(snake);
    const vals = Object.entries(obj).map(([k, v]) => this.enc(table, snake(k), v));
    this.raw.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...vals);
    const row = Object.fromEntries(cols.map((c, i) => [c, vals[i]!]));
    this.wrote({ table, id: row.id != null ? String(row.id) : row.key != null ? String(row.key) : row[cols[0]!] != null ? String(row[cols[0]!]) : null, cols: row });
    return obj;
  }

  update(table: string, id: string, patch: object, idCol = 'id'): void {
    const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
    if (!entries.length) return;
    const sets = entries.map(([k]) => `${snake(k)} = ?`).join(', ');
    const vals = entries.map(([k, v]) => this.enc(table, snake(k), v));
    this.raw.prepare(`UPDATE ${table} SET ${sets} WHERE ${idCol} = ?`).run(...vals, id);
    this.wrote({ table, id, cols: Object.fromEntries(entries.map(([k], i) => [snake(k), vals[i]!])) });
  }

  get<T>(table: string, id: string, idCol = 'id'): T | undefined {
    return this.dec<T>(table, this.raw.prepare(`SELECT * FROM ${table} WHERE ${idCol} = ?`).get(id) as Row | undefined);
  }

  /** `where` is raw SQL after WHERE (or empty); rows come back decoded for `table`. */
  all<T>(table: string, where = '', ...params: SqlValue[]): T[] {
    const sql = `SELECT * FROM ${table}${where ? ` WHERE ${where}` : ''}`;
    return (this.raw.prepare(sql).all(...params) as Row[]).map((r) => this.dec<T>(table, r)!);
  }

  /** Rows of `table` read from any SQL (a union with the archive, say), decoded as rows of `table`. */
  rows<T>(table: string, sql: string, ...params: SqlValue[]): T[] { return (this.raw.prepare(sql).all(...params) as Row[]).map((r) => this.dec<T>(table, r)!); }

  one<T>(table: string, where: string, ...params: SqlValue[]): T | undefined { return this.all<T>(table, `${where} LIMIT 1`, ...params)[0]; }

  query<T = Row>(sql: string, ...params: SqlValue[]): T[] { return this.raw.prepare(sql).all(...params) as T[]; }
  /** A write in plain SQL: an upsert, a bulk change. The table and what the statement says about the row are taken from the SQL for the write hook. */
  run(sql: string, ...params: SqlValue[]) {
    const r = this.raw.prepare(sql).run(...params);
    const w = parseWrite(sql, params);
    if (w) this.wrote(w);
    return r;
  }

  setting(key: string): string | null { return (this.raw.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? null; }
  setSetting(key: string, value: string) {
    this.raw.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    this.wrote({ table: 'settings', id: key, cols: { key, value } });
  }

  close() { this.raw.close(); }
}
