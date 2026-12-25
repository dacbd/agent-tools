import type { ToolDefinition } from '@agent-tools/core';
import type { OpencodeApi } from '../client.js';
import * as input from './input.js';
import * as project from './project.js';
import * as session from './session.js';

/** Every tool by the name an agent sees. */
export const definitions = {
  opencode_project_list: project.list,
  opencode_session_list: session.list,
  opencode_session_get: session.get,
  opencode_session_wait: session.wait,
  opencode_session_messages: session.messages,
  opencode_session_diff: session.diff,
  opencode_project_diff: project.diff,
  opencode_agent_list: project.agents,
  opencode_model_list: project.models,
  opencode_command_list: project.commands,

  opencode_session_abort: session.abort,

  opencode_session_start: session.start,
  opencode_session_prompt: session.prompt,
  opencode_question_answer: input.answer,
  opencode_permission_reject: input.reject,

  opencode_permission_approve: input.approve,
  opencode_session_delete: session.remove,
  opencode_session_revert: session.revert,
  opencode_session_unrevert: session.unrevert,
  opencode_worktree_remove: project.removeWorktree,
} satisfies Record<string, ToolDefinition<OpencodeApi>>;

export type OpencodeToolName = keyof typeof definitions;
