import { setTimeout as sleep } from 'node:timers/promises';
import { badRequest, ToolError } from '@agent-tools/core';
import type { PermissionRequest, QuestionRequest, Session, SessionStatus } from '@opencode-ai/sdk/v2/client';
import type { OpencodeApi } from './client.js';
import { date, type MessageWithParts, presentError, presentSession, shortenAll, textOf } from './present.js';

const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 10_000;

export interface SessionState {
  state: 'new' | 'working' | 'needs_input' | 'finished' | 'failed' | 'stopped';
  /** Set in `needs_input`. */
  permissions?: ReturnType<typeof presentPermission>[];
  questions?: ReturnType<typeof presentQuestion>[];
  /** Why the session is `failed` or `stopped`, or what it is retrying. */
  error?: string;
  note?: string;
}

type Statuses = Record<string, SessionStatus>;

export function getSession(client: OpencodeApi, sessionID: string): Promise<Session> {
  return client.call((sdk, options) => sdk.session.get({ sessionID }, options));
}

export function getStatuses(client: OpencodeApi, directory: string): Promise<Statuses> {
  return client.call((sdk, options) => sdk.session.status({ directory }, options));
}

export const isBusy = (status: SessionStatus | undefined) => status !== undefined && status.type !== 'idle';

/** The newest messages of a session, oldest first. */
export function getMessages(
  client: OpencodeApi,
  sessionID: string,
  limit?: number,
): Promise<MessageWithParts[]> {
  return client.call((sdk, options) => sdk.session.messages({ sessionID, limit }, options));
}

/** Works out how a session is doing, which opencode itself only knows while it is busy. */
export async function getState(client: OpencodeApi, session: Session): Promise<SessionState> {
  const found = await look(client, session);
  if (found) return found;
  // A prompt is saved just before the session becomes busy, so look again before calling it unanswered.
  await sleep(500, undefined, { signal: client.signal });
  return (
    (await look(client, session)) ?? {
      state: 'stopped',
      note: 'The last prompt was not answered. The server may have been restarted.',
    }
  );
}

async function look(client: OpencodeApi, session: Session): Promise<SessionState | undefined> {
  // In this order, or a session that finishes in between looks as if it was interrupted.
  const statuses = await getStatuses(client, session.directory);
  const status = statuses[session.id];
  if (status && isBusy(status)) {
    const input = await getNeededInput(client, session, statuses);
    if (input) return { state: 'needs_input', ...input };
    if (status.type !== 'retry') return { state: 'working' };
    const { attempt, next, message } = status;
    const note = `Attempt ${attempt} failed. opencode keeps retrying, next at ${date(next)}.`;
    return { state: 'working', error: message, note };
  }

  const info = (await getMessages(client, session.id, 1)).at(-1)?.info;
  if (!info) return { state: 'new' };
  if (info.role === 'user') return undefined;
  if (info.error?.name === 'MessageAbortedError') return { state: 'stopped', note: 'It was aborted.' };
  if (info.error) return { state: 'failed', error: presentError(info.error) };
  if (!info.finish || info.finish === 'tool-calls' || info.finish === 'unknown') {
    return { state: 'stopped', note: 'It was interrupted before it was done.' };
  }
  if (info.finish === 'stop') return { state: 'finished' };
  return { state: 'finished', note: `The model ended its reply because of: ${info.finish}` };
}

/** Finds what a session, or a subagent it started, is waiting for. */
async function getNeededInput(client: OpencodeApi, session: Session, statuses: Statuses) {
  const { directory } = session;
  const [permissions, questions] = await Promise.all([
    client.call((sdk, options) => sdk.permission.list({ directory }, options)),
    client.call((sdk, options) => sdk.question.list({ directory }, options)),
  ]);

  const parents = new Map<string, Promise<string | undefined>>();
  const belongs = async (id: string | undefined): Promise<boolean> => {
    if (id === undefined || id === session.id) return id !== undefined;
    let parent = parents.get(id);
    if (!parent) {
      parent = getSession(client, id).then(({ parentID }) => parentID);
      parents.set(id, parent);
    }
    return belongs(await parent);
  };
  const relevant = async <T extends { sessionID: string }>(requests: T[]) => {
    // Requests of a subagent are still listed for a while after it was aborted.
    const live = requests.filter(({ sessionID }) => isBusy(statuses[sessionID]));
    const matches = await Promise.all(live.map(({ sessionID }) => belongs(sessionID)));
    return live.filter((_, index) => matches[index]);
  };

  const ownPermissions = await relevant(permissions);
  const ownQuestions = await relevant(questions);
  if (ownPermissions.length === 0 && ownQuestions.length === 0) return undefined;
  return {
    ...(ownPermissions.length > 0 && { permissions: ownPermissions.map(presentPermission) }),
    ...(ownQuestions.length > 0 && { questions: ownQuestions.map(presentQuestion) }),
  };
}

function presentPermission({ id, permission, patterns, metadata }: PermissionRequest) {
  return { permissionID: id, permission, patterns, details: shortenAll(metadata, 2_000) };
}

function presentQuestion({ id, questions }: QuestionRequest) {
  return { questionID: id, questions };
}

/** Everything worth knowing about a session at a glance. */
export async function getReport(client: OpencodeApi, sessionID: string) {
  const session = await getSession(client, sessionID);
  const state = await getState(client, session);
  const messages = await getMessages(client, sessionID, 10);
  const lastPrompt = messages.findLastIndex(({ info }) => info.role === 'user');
  const reply = messages
    .slice(lastPrompt + 1)
    .map(textOf)
    .findLast((text) => text !== '');
  const { cost, tokens } = session;
  return {
    ...presentSession(session),
    ...state,
    ...(reply && { lastReply: reply }),
    ...(cost !== undefined && { cost }),
    ...(tokens && { tokens: { input: tokens.input, output: tokens.output } }),
  };
}

export interface PromptInput {
  prompt: string;
  command?: string | undefined;
  agent?: string | undefined;
  /** As `provider/model`. */
  model?: string | undefined;
}

/**
 * Checks that opencode knows what a prompt refers to. It accepts prompts it
 * cannot run just the same, and only mentions the reason in its log.
 */
export async function checkPrompt(client: OpencodeApi, directory: string, input: PromptInput): Promise<void> {
  const { agent, model, command, prompt } = input;
  if (!prompt.trim() && !command) throw badRequest('prompt must not be empty');
  if (agent) {
    const agents = await client.call((sdk, options) => sdk.app.agents({ directory }, options));
    const usable = agents.filter(({ hidden, mode }) => !hidden && mode !== 'subagent');
    checkKnown(
      'agent',
      agent,
      usable.map(({ name }) => name),
    );
  }
  if (model) {
    const { providers } = await client.call((sdk, options) => sdk.config.providers({ directory }, options));
    const models = providers.flatMap(({ id, models }) => Object.keys(models).map((name) => `${id}/${name}`));
    checkKnown('model', model, models);
  }
  if (command) {
    const commands = await client.call((sdk, options) => sdk.command.list({ directory }, options));
    checkKnown(
      'command',
      command,
      commands.map(({ name }) => name),
    );
  }
}

function checkKnown(what: string, name: string, known: string[]): void {
  if (known.includes(name)) return;
  const shown = known.slice(0, 50).join(', ');
  throw badRequest(
    `This project has no ${what} "${name}"`,
    `Available: ${shown || 'none'}${known.length > 50 ? ` and ${known.length - 50} more` : ''}`,
  );
}

/** Sends a prompt that was checked, and returns once the coding agent has started on it. */
export async function sendPrompt(client: OpencodeApi, session: Session, input: PromptInput) {
  const { id: sessionID, directory } = session;
  const isWorking = async () => isBusy((await getStatuses(client, directory))[sessionID]);
  const queued = await isWorking();
  const previous = await newestPrompt(client, sessionID);

  // Without an agent, opencode would switch to the default one, which may be allowed to do more.
  const agent = input.agent ?? session.agent;
  const { variant, ...model } = chooseModel(session, input) ?? {};
  const target = { sessionID, agent, variant };
  const disconnect = new AbortController();
  let failure: { error: unknown } | undefined;
  if (input.command) {
    const { command, prompt } = input;
    const signal = client.signal ? AbortSignal.any([client.signal, disconnect.signal]) : disconnect.signal;
    const request = {
      ...target,
      command,
      arguments: prompt,
      ...('modelID' in model && { model: `${model.providerID}/${model.modelID}` }),
    };
    // This is only answered when the coding agent is done, but it carries on if nobody waits for that.
    client
      .call((sdk, options) => sdk.session.command(request, options), signal)
      .catch((error: unknown) => {
        failure = { error };
      });
  } else {
    const parts = [{ type: 'text' as const, text: input.prompt }];
    await client.call((sdk, options) =>
      sdk.session.promptAsync({ ...target, parts, ...('modelID' in model && { model }) }, options),
    );
  }

  try {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (failure) throw failure.error;
      const newest = await newestPrompt(client, sessionID);
      if (newest && newest.id !== previous?.id && (newest.answered || (await isWorking()))) return { queued };
      await sleep(200, undefined, { signal: client.signal });
    }
  } finally {
    disconnect.abort();
  }
  throw new ToolError({
    reason: 'NotStarted',
    message: 'opencode accepted the prompt but did not start working on it. Its log has the reason.',
  });
}

function chooseModel(session: Session, input: PromptInput) {
  if (input.model) {
    const [providerID = '', ...modelID] = input.model.split('/');
    return { providerID, modelID: modelID.join('/') };
  }
  // Another agent may come with its own model.
  if (!session.model || (input.agent && input.agent !== session.agent)) return undefined;
  const { providerID, id, variant } = session.model;
  return { providerID, modelID: id, ...(variant && variant !== 'default' && { variant }) };
}

async function newestPrompt(client: OpencodeApi, sessionID: string) {
  const messages = await getMessages(client, sessionID, 5);
  const index = messages.findLastIndex(({ info }) => info.role === 'user');
  const message = messages[index];
  return message && { id: message.info.id, answered: index < messages.length - 1 };
}

/** Aborts what a session is doing, if anything, and waits until it has stopped. */
export async function stopSession(client: OpencodeApi, { id: sessionID, directory }: Session): Promise<void> {
  const isWorking = async () => isBusy((await getStatuses(client, directory))[sessionID]);
  if (!(await isWorking())) return;
  await client.call((sdk, options) => sdk.session.abort({ sessionID }, options));
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  while (await isWorking()) {
    if (Date.now() > deadline) {
      throw new ToolError({ reason: 'Timeout', message: 'The session did not stop in time' });
    }
    await sleep(200, undefined, { signal: client.signal });
  }
}
