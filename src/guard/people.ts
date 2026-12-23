/**
 * Connector tools that write to people. Texts to people go only through `message_send`, `thread_reply` and
 * `slack_react`, after the owner's approval: never through `outside_call`, whatever the class table says.
 */

/** The known ones, by tool name as the connectors call them. */
export const PEOPLE_FACING: readonly string[] = [
  // Slack
  'slack_send_message', 'slack_send_message_draft', 'slack_schedule_message', 'slack_add_reaction', 'slack_create_conversation', 'slack_complete_file_upload', 'slack_get_file_upload_url',
  // Gmail
  'send_message', 'reply', 'forward', 'create_draft', 'update_draft',
  // Calendar
  'create_event', 'update_event', 'delete_event', 'respond_to_event',
  // Drive
  'share_file',
];

/**
 * Words in a tool's name that mean it most likely reaches people. A new or renamed connector without annotations would
 * otherwise be `ext.send`, run at level 2 and reach people without the owner.
 */
export const PEOPLE_WORDS: readonly string[] = ['send', 'reply', 'forward', 'post', 'message', 'comment', 'share', 'invite', 'react', 'publish', 'schedule', 'draft', 'mention', 'notify', 'email'];

/**
 * Whether a tool writes to people: on the fixed list, or (unless the tool says it is read-only) with one of the words in
 * its name, case aside. A full `mcp__server__tool` name counts by its tool part.
 */
export function isPeopleFacing(tool: string, readOnly?: boolean): boolean {
  const name = (tool.startsWith('mcp__') ? tool.split('__').slice(2).join('__') : tool).trim();
  if (PEOPLE_FACING.includes(name)) return true;
  if (readOnly === true) return false;
  const low = name.toLowerCase();
  return PEOPLE_WORDS.some((w) => low.includes(w));
}

/** What the agent is told when it tries one. */
export const PEOPLE_REFUSAL = (tool: string) => `инструмент ${tool} пишет людям. Тексты людям идут только через message_send, thread_reply и slack_react: их одобряет владелец`;
