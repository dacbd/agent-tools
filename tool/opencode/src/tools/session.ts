import { badRequest, pollUntil, ToolError } from '@agent-tools/core';
import type { SessionInfo } from '@opencode/client';
import type { OpencodeApi } from '../client.js';
import { defineTool, directory, file, sessionID, ToolMode, z } from '../define.js';
import { MAX_PATCHES, presentDiffs, presentMessage, presentSession } from '../present.js';
import { checkDirectory, createWorktree, getLocation } from '../project.js';
import {
  checkPrompt,
  getActive,
  getAll,
  getReport,
  getSession,
  getState,
  sendPrompt,
  stopSession,
} from '../session.js';

export const list = defineTool({
  mode: ToolMode.ReadOnly,
  description: 'List coding agent sessions, most recently used first, and which of them are busy.',
  input: z.object({
    directory: directory.optional().describe('Only sessions of this project. Defaults to all projects'),
    search: z.string().optional().describe('Only sessions with this text in their title'),
    limit: z.number().int().min(1).max(100).default(20),
  }),
  async run({ directory: path, search, limit }, { client }) {
    // Worktrees and other clones belong to the same project.
    const project = path && (await getLocation(client, await checkDirectory(client, path))).project.id;
    const filter = { parentID: null, archived: false, search, limit, ...(project && { project }) };
    const { data } = await client.call((sdk, options) => sdk.session.list(filter, options));
    const active = await getActive(client);
    return {
      sessions: data
        .toSorted((a, b) => b.time.updated - a.time.updated)
        .map((session) => ({ ...presentSession(session), busy: active.has(session.id) })),
    };
  },
});

const STATES =
  'The state is "working", "needs_input" (with the permissions or questions it waits for), "finished", "failed", "stopped" (aborted or interrupted) or "new".';

export const get = defineTool({
  mode: ToolMode.ReadOnly,
  description: `Show how a session is doing, with its last reply. ${STATES}`,
  input: z.object({ sessionID }),
  async run({ sessionID }, { client }) {
    return getReport(client, sessionID);
  },
});

export const wait = defineTool({
  mode: ToolMode.ReadOnly,
  description: `Wait until coding agents are done, and return their replies. Returns early when one of them needs input, because it does nothing until it gets that. ${STATES}`,
  input: z.object({
    sessionIDs: z.array(sessionID).min(1).max(20),
    until: z
      .enum(['all', 'any'])
      .default('all')
      .describe('Whether to wait for all sessions or for the first'),
    timeoutSeconds: z.number().int().min(1).max(3_600).default(300),
  }),
  async run({ sessionIDs, until, timeoutSeconds }, { client, signal }) {
    const sessions = await Promise.all(sessionIDs.map((id) => getSession(client, id)));
    const { done } = await pollUntil(timeoutSeconds, signal, async () => {
      const states = await Promise.all(
        sessions.map(async (session) => (await getState(client, session)).state),
      );
      const settled = states.filter((state) => state !== 'working');
      const enough = settled.length >= (until === 'all' ? states.length : 1);
      return { done: enough || states.includes('needs_input') };
    });
    return {
      ...(!done && { timedOut: true, note: 'They are still working. Wait again or look at their messages.' }),
      sessions: await Promise.all(sessionIDs.map((id) => getReport(client, id))),
    };
  },
});

export const messages = defineTool({
  mode: ToolMode.ReadOnly,
  description: 'Read the conversation of a session, including the tools the coding agent used. Newest last.',
  input: z.object({
    sessionID,
    limit: z.number().int().min(1).max(50).default(10),
    before: z.string().optional().describe('Cursor from a previous result, to read what came before'),
    includeToolOutput: z.boolean().default(false),
  }),
  async run({ sessionID, limit, before, includeToolOutput }, { client }) {
    let cursor = before;
    while (true) {
      const page = cursor ? { cursor } : { order: 'desc' as const };
      const { data, cursor: next } = await client.call((sdk, options) =>
        sdk.message.list({ sessionID, limit, ...page }, options),
      );
      const messages = data.flatMap((message) => presentMessage(message, includeToolOutput) ?? []).reverse();
      cursor = (data.length === limit && next.next) || undefined;
      // A page can have nothing but messages that are left out.
      if (messages.length > 0 || !cursor) return { messages, ...(cursor && { before: cursor }) };
    }
  },
});

export const diff = defineTool({
  mode: ToolMode.ReadOnly,
  description:
    'Show which files changed while a session worked on each of its prompts. Only available for projects in Git.',
  input: z.object({ sessionID, file }),
  async run({ sessionID, file }, { client }) {
    const [users, idles] = await Promise.all([
      getAll(client, sessionID, 'user'),
      getAll(client, sessionID, 'idle'),
    ]);
    // Prompts that arrived while it was working have no changes of their own.
    const first = users.filter((user, index) => {
      const previous = users[index - 1];
      if (!previous) return true;
      const between = (time: number) => time >= previous.time.created && time <= user.time.created;
      return idles.some(({ time }) => between(time.created));
    });
    const budget = { left: MAX_PATCHES };
    const prompts = [];
    for (const { id: messageID } of first) {
      const request = { sessionID, from: messageID, context: 3 };
      const diffs = await client.call((sdk, options) => sdk.session.diff(request, options));
      const files = presentDiffs(diffs, file, budget);
      if (files.length > 0) prompts.push({ messageID, files });
    }
    return { prompts };
  },
});

export const abort = defineTool({
  mode: ToolMode.Operate,
  description:
    'Stop what a coding agent is doing, including its subagents. Changes it already made stay, and it can be given a new prompt.',
  input: z.object({ sessionID }),
  async run({ sessionID }, { client }) {
    await getSession(client, sessionID);
    await stopSession(client, sessionID);
    return getReport(client, sessionID);
  },
});

const agent = z
  .string()
  .min(1)
  .optional()
  .describe('Agent to use, such as "build" for making changes or "plan" for planning without changing files');

const model = z.string().min(1).optional().describe('Model to use, as "provider/model"');

const command = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Name of a slash command of the project to run, without the slash. The prompt becomes its arguments',
  );

export const start = defineTool({
  mode: ToolMode.Create,
  description:
    "Start a coding agent on a task in a project on the opencode server. It works on its own from here: use opencode_session_wait to get its reply. Several can work at the same time, but those in the same project need a worktree each to stay out of each other's way.",
  input: z.object({
    directory,
    prompt: z
      .string()
      .describe(
        'The task. The coding agent sees the project but not this conversation, so include what it needs',
      ),
    title: z.string().min(1).optional().describe('Title of the session. Generated if left out'),
    agent: agent.describe(`${agent.description}. Defaults to the default agent of the project`),
    model,
    command,
    worktree: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Work in a new Git worktree with this name, on a branch of its own that starts at the last commit',
      ),
  }),
  async run({ directory: path, title, worktree: name, ...input }, { client }) {
    const directory = await checkDirectory(client, path);
    await checkPrompt(client, directory, input);
    const worktree = name ? await createWorktree(client, directory, { name }) : undefined;
    const session = await client.call((sdk, options) =>
      sdk.session.create({ title, location: { directory: worktree?.directory ?? directory } }, options),
    );
    await send(client, session, input);
    return {
      sessionID: session.id,
      directory: session.location.directory,
      ...(worktree && { branch: worktree.branch }),
      state: 'working',
    };
  },
});

/** Mentions the session in errors, because it exists even if the prompt failed. */
async function send(client: OpencodeApi, session: SessionInfo, input: Parameters<typeof sendPrompt>[2]) {
  try {
    await sendPrompt(client, session, input);
  } catch (error) {
    if (!(error instanceof ToolError)) throw error;
    throw new ToolError({
      ...error.details,
      hint: `The session ${session.id} was created and can be prompted`,
    });
  }
}

export const prompt = defineTool({
  mode: ToolMode.Create,
  description:
    'Give a session its next prompt. It remembers its conversation, and keeps its agent and model unless told otherwise. If it is still working, it takes the prompt into account as soon as it can. Use opencode_session_wait to get its reply.',
  input: z.object({ sessionID, prompt: z.string(), agent, model, command }),
  async run({ sessionID, ...input }, { client }) {
    const session = await getSession(client, sessionID);
    await checkPrompt(client, session.location.directory, input);
    const { queued } = await sendPrompt(client, session, input);
    return { sessionID, state: 'working', ...(queued && { queued }) };
  },
});

export const remove = defineTool({
  mode: ToolMode.Destructive,
  description:
    'Permanently delete a session with its conversation and subagent sessions, stopping it first if necessary. Changes it made to files stay.',
  input: z.object({ sessionID }),
  async run({ sessionID }, { client }) {
    // Deleting a session does not stop its subagents.
    await getSession(client, sessionID);
    await stopSession(client, sessionID);
    await client.call((sdk, options) => sdk.session.remove({ sessionID }, options));
    return { deleted: sessionID };
  },
});

export const revert = defineTool({
  mode: ToolMode.Destructive,
  advanced: true,
  description:
    'Undo a prompt and everything after it, including the changes to files. opencode_session_unrevert can bring it back until the session gets a new prompt. Only available for projects in Git.',
  input: z.object({
    sessionID,
    messageID: z.string().startsWith('msg_').describe('ID of the prompt, from opencode_session_diff'),
  }),
  async run({ sessionID, messageID }, { client }) {
    const prompts = await getAll(client, sessionID, 'user');
    if (!prompts.some(({ id }) => id === messageID)) {
      throw badRequest(`The session has no prompt with the ID "${messageID}"`);
    }
    const request = { sessionID, messageID, files: true };
    const { files = [] } = await client.call((sdk, options) => sdk.session.revert.stage(request, options));
    return { revertedTo: messageID, files: presentDiffs(files, undefined) };
  },
});

export const unrevert = defineTool({
  mode: ToolMode.Destructive,
  advanced: true,
  description: 'Bring back what opencode_session_revert undid, including the changes to files.',
  input: z.object({ sessionID }),
  async run({ sessionID }, { client }) {
    const { revert } = await getSession(client, sessionID);
    if (!revert) throw badRequest('Nothing is reverted in this session');
    await client.call((sdk, options) => sdk.session.revert.clear({ sessionID }, options));
    return { restored: revert.messageID };
  },
});
