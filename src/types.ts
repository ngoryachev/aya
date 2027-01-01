/** Domain types of the team layer. Field names are camelCase here and snake_case in SQLite (see db.ts). */

export const DECISION_CLASSES = ['architecture', 'data', 'api', 'product', 'security', 'infra', 'process'] as const;
export type DecisionClass = typeof DECISION_CLASSES[number];
export const CLASS_TITLES: Record<DecisionClass, string> = {
  architecture: 'Архитектура', data: 'Данные', api: 'Контракты и API', product: 'Продукт и интерфейс',
  security: 'Безопасность', infra: 'Инфраструктура и релизы', process: 'Процесс',
};

export interface Node { id: string; name: string; kind: 'local' | 'remote'; address: string | null; status: 'online' | 'offline' }

export interface Persona {
  id: string; name: string; title: string; expertise: string;
  channel: string; address: string; timezone: string | null;
  /** After this many hours without a reply the decision goes up to the owner. */
  responseHours: number;
  contactLimitPerWeek: number | null;
  /** Decision classes where this person's answer is binding / only advice. */
  classesRequired: DecisionClass[]; classesAdvisory: DecisionClass[];
  /** AI stand-in, switched on by the owner by hand, allowed for the listed classes only. */
  substituteOn: boolean; substituteClasses: DecisionClass[];
  /**
   * Someone the team hands whole work to, an outside bot say: what they write is collected, and the agent is woken
   * once they fall quiet, with all of it, instead of at every message.
   */
  handoff: boolean;
  notes: string; isOwner: boolean; createdAt: string;
}

export interface Role {
  id: string; name: string; title: string; responsibilities: string;
  /** Path of the prompt file (relative to prompts/) or inline text. */
  prompt: string; tools: string[]; model: string | null;
  /** What the role has learnt and the owner's rules for it: read by every agent of the role, in every project. */
  memory: string;
  /** Classes this role may decide when the owner routes a decision to it. */
  canDecide: DecisionClass[];
  /** Outside tool servers only the agents of this role get, each with the tools they may call. */
  mcp: RoleMcpServer[];
}

/**
 * A tool server (MCP) attached to one role: a local program (`command`, stdio) or a remote one (`url`, HTTP).
 * Only the tools listed are allowed; the rest of the server stays out of reach. In `env` and `headers` a value may
 * name a variable of the service as `${NAME}`, so secrets stay out of the database.
 */
export interface RoleMcpServer { name: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string; headers?: Record<string, string>; tools: string[] }

export type AgentStatus = 'idle' | 'working' | 'paused';
export interface Agent {
  id: string; alias: string; roleId: string; projectId: string; nodeId: string;
  /** Agent id of the superior; null means the owner. */
  reportsTo: string | null; model: string | null; status: AgentStatus;
  sessionId: string | null; memory: string; createdAt: string;
  /** Outside tool servers this agent gets on top of its role's: the owner's Telegram for one PM, say. */
  mcp?: RoleMcpServer[];
}

export interface ContentPolicy { denyPatterns: string[]; maxChars: number; allowCode: boolean }
export interface Project {
  id: string; name: string; goal: string; repoPath: string | null;
  executor: string; pipeline: string | null;
  /** Where this project's issues are in the company tracker: a project key or a JQL condition. */
  trackerProject: string | null;
  /** The branch the work starts from and is merged into, when it is not the repository's main one. */
  baseBranch: string | null;
  /** All repositories of the project. `repoPath` and `baseBranch` repeat the first one. Empty for a project set up with one repository before there could be several. */
  repos: Repo[];
  /** The GitHub account the team pushes and opens pull requests with (a login `gh` is signed in to). */
  ghUser: string | null;
  policy: ContentPolicy; status: 'active' | 'paused'; memory: string;
  budgetUsd: number | null; createdAt: string;
  /** Who merges accepted work: the owner, or the tech lead when the owner delegated it. */
  mergeBy: 'owner' | 'techlead';
  /**
   * Who accepts finished work. `people`: the PM hands a package to human testers. `executor`: the team accepts it
   * itself — the executor's own test phase is enough for its work, and what a developer did directly goes to the tester agent.
   */
  acceptance: 'people' | 'executor';
  /** The chat channel where the team announces pull requests for review; the owner's reviews are marked there. */
  reviewChannel: string | null;
  /** Chat channels where the team may answer in threads, with the owner's approval: channel ids, separated by commas. */
  writeChannels: string | null;
  /** Whom to call when the owner's own pull request is announced there: chat user ids, separated by commas. */
  reviewers: string | null;
  /** The owner's pull requests created before this moment are not announced: only what came after the feature was switched on. */
  announceSince: string | null;
  /**
   * Branches where work is put together and checked later as a whole, separated by commas. The tech lead merges there
   * after his own look at the diff, without a reviewer's approval and before the testers accept the task.
   */
  integrationBranches: string | null;
  /** Branches work is merged into as soon as the reviewer approved its pull request; the testers check it there later. `repo:branch`, or a bare branch for every repository. */
  reviewedBranches: string | null;
  /** The owner's keys, by name, that go into the shells of the project's agents: a login he gave the team for its work. */
  shellKeys: string | null;
  /** How a pull request a developer opened directly is merged. */
  mergeMethod: 'merge' | 'squash' | 'rebase';
  /** What the gateway puts in front of an agent's message to a person and of its tracker comment: `[alias · role]`, `[role]` or nothing. */
  signature: 'full' | 'role' | 'none';
  /**
   * The project keeps to itself: what is learnt from the owner's feedback here stays a rule of this project, and its
   * agents do not read the rules learnt in other projects. The owner's own common memory is still read.
   */
  isolated: boolean;
  /** The project's own Telegram bot: the owner talks to the team there, and the team's news for the owner goes there. */
  telegram: ProjectTelegram | null;
  /** The PM hears what people write to the owner in Slack: in threads he took part in and in his direct messages. */
  watchOwnerSlack: boolean;
}

/** A bot of one project. The token is not stored: `tokenEnv` names the variable of the service that holds it. Only `chatId` is listened to. */
export interface ProjectTelegram { tokenEnv: string; chatId: string }

export const TASK_STATUSES = ['open', 'in_progress', 'blocked', 'verify', 'done', 'cancelled', 'obsolete'] as const;
export type TaskStatus = typeof TASK_STATUSES[number];
/** One repository of a project: the team keeps its own clone of it and gives every agent a working copy. */
export interface Repo {
  /** Short name the team calls it by; also the directory of an agent's working copy when the project has several. */
  name: string;
  /** Local clone the team's own clone is made from. */
  path: string;
  /** The branch work starts from and is merged into; the repository's main one when not set. */
  baseBranch: string | null;
}

export interface IntakeGap { what: string; resolution: 'self' | 'human'; note?: string }
export interface Task {
  id: string; projectId: string; parentId: string | null; title: string; description: string;
  status: TaskStatus; assigneeId: string | null; createdBy: string; priority: number;
  externalKey: string | null; externalUrl: string | null;
  intake: { ready: boolean; gaps: IntakeGap[]; at: string } | null;
  executorRef: string | null; executorStatus: string | null; prUrl: string | null;
  /** The repository the task's code work goes to, by name; null while the project has one. */
  repo: string | null;
  /** The branch this task starts from and is merged into, when it is not the project's own: a hotfix from a release branch, a fix that goes to `develop`. */
  workBase: string | null;
  obsoleteReason: string | null; packageId: string | null; takenOver: boolean;
  /** The executor's branch with this task's work. */
  branch: string | null;
  /** The unfinished dependency whose branch this task was started from (stacked work). */
  baseTaskId: string | null;
  /** The base went back to rework after this task was started from it: the work must be brought up to date. */
  staleBase: boolean;
  /** The work is merged into the branch it was based on. */
  merged: boolean;
  /** The goal the task works towards; a subtask without one belongs to its parent's goal. */
  goalId: string | null;
  /**
   * The owner's pause, with its reason: neither a status nor a blocker. Nobody nudges or starts the task while it is set.
   * Derived from `pauses` (the task's own active pause, else the active pause of its tracker ticket) by team.task() and
   * team.tasks(); a raw row of `tasks` does not carry it.
   */
  pausedReason: string | null;
  /** What the executor does on this task: 'review' is a review of somebody else's pull request, with no work of the team's own; null is ordinary work. */
  executorKind: 'review' | null;
  /** The number of the pull request under review, for a review task. */
  reviewPr: number | null;
  /** What the finished review found, kept after the executor's task is closed. */
  reviewOutcome: ReviewOutcome | null;
  createdAt: string; updatedAt: string;
}

/** The result of a code review, as the executor gives it. */
export interface ReviewOutcome {
  verdict: 'approve' | 'request_changes';
  summary: string;
  findings: { severity: 'blocking' | 'should_fix' | 'nit'; file?: string; line?: number; title: string; description: string; suggestion?: string }[];
}

export type GoalStatus = 'active' | 'achieved' | 'dropped';
/** What a project works towards, with a test of when it is reached. A project may have several. */
export interface Goal {
  id: string; projectId: string; title: string; doneCriterion: string; dueDate: string | null; status: GoalStatus;
  /** The PM's arrangement of the goal's widget; tasks it does not name are placed by their dependencies. */
  layout: GoalLayout | null; layoutAt: string | null; layoutBy: string | null;
  createdAt: string; updatedAt: string;
}

/** One line of a track: a task, somebody else's work the goal waits for, or a blocker pinned to a place. */
export type GoalLayoutItem =
  | { kind: 'task'; taskId: string; label: string }
  | { kind: 'external'; id: string; label: string; who: string; note: string; done: boolean; holds?: string }
  | { kind: 'blocker'; ref: { type: 'decision' | 'message'; id: string }; holds: string; label?: string };
export interface GoalLayout { tracks: { title?: string; items: GoalLayoutItem[] }[]; assembly: { taskId: string; label: string }[] }

/** A task in the widget: computed on read from its status, the merge and the owner's pause. */
export type WidgetState = 'not_started' | 'in_progress' | 'check' | 'accepted' | 'paused' | 'blocked';
export interface WidgetTask { kind: 'task'; taskId: string; label: string; title: string; description: string; state: WidgetState; assignee: string | null; paused: string | null; pause: { id: string; since: string; reviewOn: string } | null; href: string }
/** What holds the work, placed right before the task it holds. `owner`: it waits on the owner. */
export interface WidgetBlocker {
  kind: 'blocker'; type: 'decision' | 'approval' | 'reply' | 'blocked' | 'gap' | 'external';
  holds: string | null; owner: boolean; label: string;
  href?: string; decisionId?: string; messageId?: string; text?: string; to?: string;
  who?: string; since?: string | null; canReply?: boolean; note?: string | null;
  gapId?: string; needed?: string; externalId?: string; done?: boolean;
}
export interface WidgetAcceptedRun { kind: 'accepted_run'; count: number; items: WidgetTask[] }
export type WidgetItem = WidgetTask | WidgetBlocker | WidgetAcceptedRun;
export interface WidgetAssembly extends WidgetTask { waits: string[] }
export interface GoalCounts { accepted: number; total: number; blockers: number; owner: number }
export interface GoalWidget {
  goal: Pick<Goal, 'id' | 'projectId' | 'title' | 'doneCriterion' | 'dueDate' | 'status' | 'layoutAt' | 'layoutBy'>;
  tracks: { title: string | null; items: WidgetItem[] }[];
  assembly: (WidgetAssembly | WidgetBlocker)[];
  counts: GoalCounts;
}

export interface DecisionOption { key: string; label: string; consequences?: string }
export type DeciderKind = 'self' | 'agent' | 'persona' | 'owner';
export interface Decider { kind: DeciderKind; id?: string | null }
export type DecisionStatus = 'candidate' | 'awaiting' | 'resolved' | 'cancelled';
export interface Reinforcement {
  pivotalMatch?: boolean; deciderMatch?: boolean; classMatch?: boolean; recommendationMatch?: boolean;
  ownerNote?: string; overridden?: boolean;
}
export interface Decision {
  id: string; projectId: string; taskId: string | null; agentId: string;
  title: string; context: string; options: DecisionOption[];
  // the agent's self-assessment and the auto contour's proposal
  recommendation: string; rationale: string; klass: DecisionClass; reversible: boolean;
  importance: 'low' | 'medium' | 'high'; confidence: number;
  proposedPivotal: boolean; proposedDecider: Decider;
  // what actually happened
  status: DecisionStatus; pivotal: boolean | null; decider: Decider | null;
  classifiedBy: 'owner' | 'autonomy' | null;
  chosen: string | null; chosenComment: string | null; resolvedBy: string | null;
  bySubstitute: boolean; needsReview: boolean; reviewed: boolean;
  reinforcement: Reinforcement;
  source: 'agent' | 'checkpoint' | 'intake' | 'obsolete' | 'guard_host'; sourceRef: string | null;
  createdAt: string; classifiedAt: string | null; resolvedAt: string | null;
  /** The owner put it aside for later: it still waits, but not among what waits for him. */
  postponedAt?: string | null;
}

/** `read` is a request to read the outside world (the owner's Slack): the same door as writing, its own approval rule. */
/** `outside_call`: a call of a connector tool through the guard's hand, waiting for the owner (and its result, incoming). */
export type MessageKind = 'decision_package' | 'question' | 'status' | 'qa_handoff' | 'tracker' | 'tracker_status' | 'read' | 'review_mark' | 'review_request' | 'thread_reply' | 'reaction' | 'outside_call';
export type MessageStatus = 'pending_contact' | 'pending_approval' | 'sent' | 'blocked' | 'rejected' | 'received';
export interface Message {
  id: string; projectId: string; direction: 'out' | 'in'; channel: string;
  agentId: string | null; personaId: string | null; kind: MessageKind;
  threadId: string | null; decisionId: string | null; taskId: string | null;
  draftText: string; finalText: string | null; status: MessageStatus; edited: boolean;
  violations: string[]; externalId: string | null; rejectReason: string | null;
  /** tracker writes: what to do on the outside when the message is sent */
  action: { type: 'tracker_update'; key: string; status?: string; comment?: string; attachment?: string }
    /** a new issue in the tracker; people read it, so it waits for the owner like a comment */
    | { type: 'tracker_create'; project: string; issueType: string; title: string; description: string; labels: string[]; components?: string[] }
    /** the owner's review of a pull request, shown in the team's review channel: a line in the thread and a reaction on the message */
    | { type: 'review_mark'; conversation: string; ts: string; emoji: string; prUrl: string; reviewUrl: string }
    /** the owner's own pull request, announced in the review channel for the reviewers */
    | { type: 'review_request'; conversation: string; prUrl: string }
    /** an answer in a thread of one of the team's chat channels, in the owner's name */
    | { type: 'thread_reply'; conversation: string; ts: string }
    /** an emoji reaction on a message in Slack, in the owner's name */
    | { type: 'reaction'; conversation: string; ts: string; emoji: string }
    /** a message to a person in one of the team's chat channels, mentioning them, instead of a direct message */
    | { type: 'channel_post'; conversation: string }
    /** a standing read: a watcher reads these Slack sources by the clock; the request waits for the owner, the finds are its results */
    | { type: 'watch'; scheduleId: string }
    /** a call of a connector tool the guard put to the owner: on approval the hand makes exactly this call */
    | { type: 'outside_call'; server: string; tool: string; params: Record<string, unknown>; klass: string; hash: string; guardRowId: string; why: string }
    /** a read of Slack in `table` mode: one read tool with its parameters, made by the hand, no model */
    | { type: 'hand_read'; tool: string; params: Record<string, unknown>; decision?: 'run' | 'run_review' | 'ask_owner' } | null;
  createdAt: string; sentAt: string | null;
  /** who wrote an incoming message: in a channel's thread anyone may answer, not only a known person */
  author?: string | null;
  /** a sent question the team no longer waits an answer to, and why: answered elsewhere or no longer needed */
  settled?: string | null;
  /** a read result longer than the message keeps: the whole text is in `read_bodies`, given out by `Gateway.readText` */
  truncated?: boolean;
  /** a file that goes out with the text into an existing thread: its absolute path and its size in bytes when it was submitted */
  attachment?: { path: string; size: number } | null;
  /** a Telegram message, not in aya, this one goes out as a reply to: its message_id in the owner's chat with the person */
  replyToExternal?: string | null;
}

/** A rule learnt from the owner's feedback: for every agent, for a role, or — learnt in an isolated project — for that project only. */
export interface Knowledge {
  id: string; scope: 'all' | 'role' | 'project'; roleId: string | null; text: string;
  /** The owner's feedback the rule was taken from, as the learner read it. */
  basis: string;
  /** The project the feedback came from, when it was one; for a `project` rule, the project it holds in. */
  projectId: string | null; source: 'learned' | 'import';
  status: 'active' | 'reverted'; revertReason: string | null; createdAt: string; revertedAt: string | null;
}

/** Something the team could not do because it has no means for it: a missing tool, parameter or access. Not a choice for the owner but a thing to add. */
export interface Gap {
  id: string; projectId: string; agentId: string; taskId: string | null;
  /** What had to be done. */
  what: string;
  /** What was missing to do it. */
  needed: string;
  status: 'open' | 'closed'; note: string | null; createdAt: string; closedAt: string | null;
}

export interface StyleLesson {
  id: string; scope: 'all' | 'role' | 'persona'; scopeId: string | null;
  text: string; source: 'edit' | 'rule' | 'reject'; before: string | null; after: string | null;
  active: boolean; createdAt: string;
}

export interface Contact { agentId: string; personaId: string; status: 'pending' | 'approved' | 'denied'; createdAt: string }

export interface Checkpoint {
  id: string; projectId: string; taskId: string; executorRef: string; kind: string; title: string; summary: string;
  payload: unknown; allowed: string[]; status: 'open' | 'proposed' | 'answered' | 'gone';
  decisionId: string | null; response: unknown; createdAt: string;
}

export interface Package {
  id: string; projectId: string; title: string; taskIds: string[];
  status: 'open' | 'sent' | 'passed' | 'failed'; notes: string; createdAt: string;
}

export interface Wakeup {
  id: string; agentId: string; reason: string; payload: Record<string, unknown>;
  status: 'queued' | 'running' | 'done' | 'failed' | 'dropped'; error: string | null; createdAt: string; startedAt: string | null; endedAt: string | null;
}

export interface AgentRun {
  id: string; agentId: string; wakeupId: string; sessionId: string | null; status: 'running' | 'done' | 'failed' | 'aborted';
  costUsd: number; turns: number; summary: string; error: string | null; startedAt: string; endedAt: string | null;
  /** Tokens of the turn's main loop as the SDK reported them; null where not recorded. */
  inputTokens?: number | null; outputTokens?: number | null; cacheCreationTokens?: number | null; cacheReadTokens?: number | null;
}

export interface TrackerIssue {
  key: string; project: string; title: string; description: string; status: string;
  comments: { at: string; author: string; text: string }[]; createdAt: string; updatedAt: string;
  /** Who moved the issue between statuses and when, the oldest first. Absent when the tracker does not keep it. */
  statusHistory?: { at: string; author: string; from: string; to: string }[];
}

/** Where a pause's review date came from: the owner named it, +7 days, the end of the ticket's sprint, the migration day. */
export type PauseSource = 'owner' | 'default' | 'sprint' | 'migration';
/**
 * The owner's pause of a task or of a tracker ticket of a project, with a review date (server-local `YYYY-MM-DD`).
 * At most one active pause per target. `pausedBy`: 'owner' | 'agent:<id>' | 'system'.
 */
export interface Pause {
  id: string; projectId: string; taskId: string | null; trackerKey: string | null; reason: string;
  pausedBy: string; pausedAt: string; reviewOn: string; reviewSource: PauseSource; status: 'active' | 'lifted';
  liftedAt: string | null; liftedBy: string | null; lastRemindedOn: string | null;
}
/** A pause's review date moved: from, to, by whom, when. */
export interface PauseExtension { id: string; pauseId: string; fromOn: string; toOn: string; extendedBy: string; at: string }
/** A pause as the console and the tools show it. */
export interface PauseView {
  id: string; projectId: string;
  target: { kind: 'task'; taskId: string; title: string; externalKey: string | null } | { kind: 'ticket'; key: string; taskIds: string[] };
  reason: string; pausedBy: string; pausedAt: string; reviewOn: string; reviewSource: PauseSource; status: 'active' | 'lifted';
  liftedAt: string | null; liftedBy: string | null; lastRemindedOn: string | null;
  /** Active, and its review date has come. */
  due: boolean;
  extensions: { fromOn: string; toOn: string; by: string; at: string }[];
}

/** An assignment an agent gets by the clock: every N minutes, or at a time of day on the given days of the week (1 Monday … 7 Sunday). */
/** A sound on the owner's computer at a minute: for a call that starts, say. It rings by itself, with no turn of the agent. */
export interface Alarm {
  id: string; projectId: string; agentId: string;
  /** ISO time it rings at. */
  at: string;
  title: string; text: string;
  /** The file name in the sounds folder. */
  sound: string;
  seconds: number;
  /** set: waits; rang: played; missed: its minute passed while the service was down; cancelled; failed: the sound could not be played. */
  status: 'set' | 'rang' | 'missed' | 'cancelled' | 'failed';
  createdAt: string; rangAt: string | null;
}

export interface Schedule {
  id: string; projectId: string; agentId: string; title: string; text: string;
  at: string | null; days: number[] | null; everyMinutes: number | null;
  /** For an interval: the hours of the day it runs in, «ЧЧ:ММ-ЧЧ:ММ» local time; together with `days` its working time. Null: round the clock. */
  hours: string | null;
  /**
   * An interval that follows the activity: after a check that found something the next one comes in `minMinutes`,
   * after each quiet one the pause doubles, up to `everyMinutes`. Null: a plain interval.
   */
  minMinutes: number | null;
  /** The pause before the next check right now, for a schedule with `minMinutes`. */
  paceMinutes: number | null;
  /** A reminder: fires once at `nextRunAt` and is switched off. */
  once: boolean;
  enabled: boolean; lastRunAt: string | null; nextRunAt: string; createdAt: string;
  /**
   * A watcher: on each run aya's code polls these sources and wakes the agent only when they differ from what it saw
   * last time. Null: a plain routine, the agent is woken every time.
   */
  sources?: WatchSource[] | null;
}

/** What a watcher looks at. */
export type WatchSource =
  /** Pull requests of a repository: the open ones (of one author, if given), or the listed ones until they close. */
  | { kind: 'github'; repo: string; prs?: number[]; author?: string }
  /** Issues of the company tracker: a JQL query, the listed keys, or the project's scope. */
  | { kind: 'tracker'; jql?: string; keys?: string[] }
  /** New messages in a Slack channel or in one thread of it, of one author if given. */
  | { kind: 'slack'; channel: string; thread?: string; from?: string }
  /** The boards of the project's active goals. */
  | { kind: 'goals' };

/** What a watcher saw last time, by the key of each source, and how its polls go. */
export interface WatchState {
  scheduleId: string; state: Record<string, unknown>; checkedAt: string; changedAt: string | null;
  polls: number; quiet: number;
  /** The failure of the last poll, masked and cut; null when it went well. `errors`: failures in a row. */
  error: string | null; errorSince: string | null; errors: number;
}

/** A person met in the correspondence whom the PM proposes to add as a card. The owner decides; a declined one is not proposed again. */
export interface PersonProposal {
  id: string; projectId: string; agentId: string; name: string; address: string; title: string; expertise: string;
  why: string; source: string; status: 'proposed' | 'approved' | 'declined'; personaId: string | null; createdAt: string; decidedAt: string | null;
  /** Names of known people this one resembles without being surely the same. */
  similarTo: string | null;
  /** Where the person is written to: 'slack' or 'telegram'; null for an older proposal (Slack when it has an address). */
  channel?: string | null;
}

export interface TeamEvent {
  id: number; ts: string; projectId: string | null; type: string;
  actorKind: 'agent' | 'owner' | 'persona' | 'system'; actorId: string | null;
  taskId: string | null; decisionId: string | null; summary: string; payload: Record<string, unknown>;
}

// ------------------------------------------------------------------ compressed memory
/** A section of memory that is compressed: the project's common memory or one agent's own. Role memory and the owner's rules are not. */
export type MemoryScope = 'project' | 'agent';
/** An entry the owner took out of the journal (or edited) after a pass had used it: the next pass removes what came from it. */
export interface MemoryWithdrawn { hash: string; text: string; to: string; at: string }
export interface MemoryDispute {
  question: string; a: { text: string; source_ref: string }; b: { text: string; source_ref: string }; asked_at: string;
  answer: null | { choice: 'a' | 'b' | 'both'; note: string; at: string };
}
export interface MemorySection {
  scope: MemoryScope; ownerId: string; liveVersionId: string | null; rulesReviewedAt: string | null; compressedAt: string | null;
  attemptedAt: string | null; lastFullCheckAt: string | null; fails: number; withdrawn: MemoryWithdrawn[];
}
/** A topic of compressed memory. `place`: in the system prompt in full (body) or as an index line. A row with `redirectTo` is an old slug after a merge. */
export interface MemoryTopic {
  slug: string; title: string; summary: string; text: string; place: 'body' | 'index'; pin: 'body' | 'index' | null;
  redirectTo: string | null; disputed: MemoryDispute | null; updatedAt: string;
}
export interface MemoryRule {
  id: string; scope: MemoryScope; ownerId: string; text: string; status: 'proposed' | 'approved' | 'removed';
  sourceHash: string | null; origin: 'model' | 'owner'; replaces: string | null; versionId: string | null; createdAt: string; decidedAt: string | null;
}
export interface MemoryVersion {
  id: string; scope: MemoryScope; ownerId: string; createdAt: string; by: 'model' | 'owner' | 'restore';
  status: 'proposed' | 'live' | 'rejected' | 'superseded'; baseVersionId: string | null;
  snapshot: { topics: MemoryTopic[] }; consumed: Record<string, string>; rejectReason: string | null; model: string | null; costUsd: number;
  notes: string[] | null;
}
export interface MemoryChange {
  id: string; versionId: string; scope: MemoryScope; ownerId: string; kind: 'removed' | 'merged' | 'resolved' | 'disputed';
  topic: string; before: string; after: string; reason: string; sourceRef: string | null;
  /** The journal entries the removed text came from, when known: what ties a restore to a withdrawal. */
  fromHashes: string[]; createdAt: string; restoredAt: string | null;
}
export interface MemorySettings {
  mode: 'compressed' | 'full'; compressAt: string; compressModel: string; tailMax: number; bodyMaxProject: number; bodyMaxAgent: number;
  indexMax: number; maxUsdPass: number; maxUsdDay: number;
}
