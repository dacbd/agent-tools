import { badRequest, ToolError } from '@agent-tools/core';
import type { FormInfo, PermissionRequest, SessionInfo, SessionMessageInfo } from '@opencode/client';
import type { OpencodeApi } from './client.js';
import { date, presentError, presentModel, presentSession, replyOf, shorten, shortenAll } from './present.js';
import { waitUntilLoaded } from './project.js';

const START_TIMEOUT_MS = 15_000;
const STOP_TIMEOUT_MS = 10_000;
/** How long opencode may take between two steps that belong together. */
const SETTLE_MS = 500;

export interface SessionState {
  state: 'new' | 'working' | 'needs_input' | 'finished' | 'failed' | 'stopped';
  /** Set in `needs_input`. */
  permissions?: ReturnType<typeof presentPermission>[];
  questions?: ReturnType<typeof presentQuestions>[];
  /** Why the session is `failed`, or what it is retrying. */
  error?: string;
  note?: string;
}

export const getSession = (client: OpencodeApi, sessionID: string): Promise<SessionInfo> =>
  client.call((sdk, options) => sdk.session.get({ sessionID }, options));

/** The IDs of all sessions on the server whose agent is working. */
export async function getActive(client: OpencodeApi): Promise<Set<string>> {
  return new Set(Object.keys(await client.call((sdk, options) => sdk.session.active(options))));
}

/** The newest messages of a session, newest first. */
export async function getNewest<TYPE extends SessionMessageInfo['type']>(
  client: OpencodeApi,
  sessionID: string,
  limit: number,
  type?: TYPE,
): Promise<Extract<SessionMessageInfo, { type: TYPE }>[]> {
  const request = { sessionID, limit, type, order: 'desc' } as const;
  const { data } = await client.call((sdk, options) => sdk.message.list(request, options));
  return data as Extract<SessionMessageInfo, { type: TYPE }>[];
}

/** All messages of one type, oldest first. */
export async function getAll<TYPE extends SessionMessageInfo['type']>(
  client: OpencodeApi,
  sessionID: string,
  type: TYPE,
): Promise<Extract<SessionMessageInfo, { type: TYPE }>[]> {
  const messages: SessionMessageInfo[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = cursor ? { cursor } : { order: 'asc' as const };
    const { data, cursor: next } = await client.call((sdk, options) =>
      sdk.message.list({ sessionID, type, limit: 100, ...page }, options),
    );
    messages.push(...data);
    if (data.length < 100 || !next.next) return messages as Extract<SessionMessageInfo, { type: TYPE }>[];
    cursor = next.next;
  }
}

/** Tells which sessions are the given one, or were started by it as subagents. */
function familyOf(client: OpencodeApi, root: string) {
  const parents = new Map<string, Promise<string | undefined>>();
  const includes = async (id: string | undefined): Promise<boolean> => {
    if (id === undefined || id === root) return id !== undefined;
    let parent = parents.get(id);
    if (!parent) {
      parent = getSession(client, id).then(
        ({ parentID }) => parentID,
        // It was deleted in the meantime.
        (error) => {
          if (error instanceof ToolError && error.details.code === 404) return undefined;
          throw error;
        },
      );
      parents.set(id, parent);
    }
    return includes(await parent);
  };
  return {
    /** Those of its members that are working. Subagents run in the background, also when it is idle itself. */
    async active(): Promise<string[]> {
      const ids = [...(await getActive(client))];
      const matches = await Promise.all(ids.map(includes));
      return ids.filter((_, index) => matches[index]);
    },
  };
}

/** Works out how a session is doing, together with its subagents. */
export async function getState(client: OpencodeApi, session: SessionInfo): Promise<SessionState> {
  const found = await look(client, session, false);
  if (found?.state === 'finished') {
    const filter = { parentID: session.id, limit: 1 };
    const children = await client.call((sdk, options) => sdk.session.list(filter, options));
    if (children.data.length === 0) return found;
  } else if (found) {
    return found;
  }
  // A prompt that has only just arrived, or a subagent that is about to report back, will start it again.
  await client.pause(SETTLE_MS);
  return (await look(client, session, true)) ?? { state: 'new' };
}

/** Returns undefined if the session seems about to start, unless this is the `last` look. */
async function look(
  client: OpencodeApi,
  session: SessionInfo,
  last: boolean,
): Promise<SessionState | undefined> {
  const { id: sessionID } = session;
  // Before the messages, or a session that finishes in between looks as if it was interrupted.
  const active = await familyOf(client, sessionID).active();
  if (active.length > 0) return describeWork(client, session, active);

  const waiting = await client.call((sdk, options) => sdk.session.inbox.list({ sessionID }, options));
  if (waiting.length > 0 && !last) return undefined;
  const messages = await getNewest(client, sessionID, 10);
  const message = messages.find(({ type }) => !type.endsWith('-switched'));
  if (!message) return { state: waiting.length > 0 ? 'stopped' : 'new' };
  if (message.type !== 'idle') {
    // opencode ends every turn with an idle message.
    if (!last) return undefined;
    const note = 'It was interrupted before it was done. The server may have been restarted.';
    return { state: 'stopped', note };
  }
  if (message.outcome === 'interrupted') return { state: 'stopped', note: 'It was aborted.' };
  if (message.outcome === 'failed') {
    return { state: 'failed', error: message.error ? presentError(message.error) : 'No reason was given' };
  }
  const reply = messages.find((each) => each.type === 'assistant');
  if (!reply?.finish || reply.finish === 'stop') return { state: 'finished' };
  return { state: 'finished', note: `The model ended its reply because of: ${reply.finish}` };
}

async function describeWork(
  client: OpencodeApi,
  { id, location }: SessionInfo,
  active: string[],
): Promise<SessionState> {
  const [permissions, forms] = await Promise.all([
    client.call((sdk, options) => sdk.permission.request.list({ location }, options)),
    client.call((sdk, options) => sdk.form.list({ location }, options)),
  ]);
  const own = <T extends { sessionID: string }>({ data }: { data: T[] }) =>
    data.filter(({ sessionID }) => active.includes(sessionID));
  const [ownPermissions, ownForms] = [own(permissions), own(forms)];
  if (ownPermissions.length > 0 || ownForms.length > 0) {
    return {
      state: 'needs_input',
      ...(ownPermissions.length > 0 && { permissions: ownPermissions.map(presentPermission) }),
      ...(ownForms.length > 0 && { questions: ownForms.map(presentQuestions) }),
    };
  }
  const [message] = await getNewest(client, id, 1);
  if (message?.type !== 'assistant' || !message.retry || message.time.completed) return { state: 'working' };
  const { attempt, at, error } = message.retry;
  const note = `Attempt ${attempt} failed. opencode keeps retrying, next at ${date(at)}.`;
  return { state: 'working', error: presentError(error), note };
}

function presentPermission({ id, sessionID, action, resources, message, metadata }: PermissionRequest) {
  return {
    permissionID: id,
    // Of the subagent, if it was one that asked.
    sessionID,
    permission: action,
    patterns: resources.map((resource) => shorten(resource, 2_000)),
    ...(message && { message: shorten(message, 2_000) }),
    ...(metadata && { details: shortenAll(metadata, 2_000) }),
  };
}

/** The fields of a form that take an answer. */
export const questionsOf = ({ fields }: FormInfo) =>
  fields.flatMap((field) => (field.type === 'external' || field.hidden ? [] : [field]));

function presentQuestions(form: FormInfo) {
  const links = form.fields.flatMap((field) => (field.type === 'external' ? [field.url] : []));
  return {
    questionID: form.id,
    sessionID: form.sessionID,
    questions: questionsOf(form).map((field) => ({
      question: field.description ?? field.title ?? field.key,
      ...(field.description && field.title && { header: field.title }),
      ...(field.type !== 'string' && field.type !== 'multiselect' && { type: field.type }),
      ...('options' in field &&
        field.options && {
          options: field.options.map(({ value, description }) => ({
            label: value,
            ...(description && { description }),
          })),
        }),
      ...(field.type === 'multiselect' && { multiple: true }),
    })),
    ...(links.length > 0 && { links }),
  };
}

/** Everything worth knowing about a session at a glance. */
export async function getReport(client: OpencodeApi, sessionID: string) {
  const state = await getState(client, await getSession(client, sessionID));
  // Again, because its title, agent and cost may have changed.
  const session = await getSession(client, sessionID);
  const messages = await getNewest(client, sessionID, 50);
  const lastPrompt = messages.findIndex(({ type }) => type === 'user');
  const replies = messages.flatMap((message) => (message.type === 'assistant' ? [message] : []));
  const reply = messages
    .slice(0, lastPrompt === -1 ? undefined : lastPrompt)
    .map((message) => (message.type === 'assistant' ? replyOf(message) : ''))
    .find((text) => text !== '');
  const { cost, tokens } = session;
  return {
    // What a session uses by default is only known from its messages.
    ...(replies[0] && { agent: replies[0].agent, model: presentModel(replies[0].model) }),
    ...presentSession(session),
    ...state,
    ...(reply && { lastReply: reply }),
    cost,
    tokens: { input: tokens.input, output: tokens.output },
  };
}

export interface PromptInput {
  prompt: string;
  command?: string | undefined;
  agent?: string | undefined;
  /** As `provider/model`. */
  model?: string | undefined;
}

/** Checks that opencode knows what a prompt refers to, before anything is created for it. */
export async function checkPrompt(client: OpencodeApi, directory: string, input: PromptInput): Promise<void> {
  if (!input.prompt.trim() && !input.command) throw badRequest('prompt must not be empty');
  await checkNames(client, directory, input);
}

/** Checks that a project has an agent, a model and a command. */
export async function checkNames(
  client: OpencodeApi,
  directory: string,
  { agent, model, command }: Omit<PromptInput, 'prompt'>,
): Promise<void> {
  if (!agent && !model && !command) return;
  const location = { directory };
  await waitUntilLoaded(client, directory);
  if (agent) {
    const { data } = await client.call((sdk, options) => sdk.agent.list({ location }, options));
    const usable = data.filter(({ hidden, mode }) => !hidden && mode !== 'subagent');
    checkKnown(
      'agent',
      agent,
      usable.map(({ id }) => id),
    );
  }
  if (model) {
    const { data } = await client.call((sdk, options) => sdk.model.list({ location }, options));
    checkKnown('model', model, data.map(presentModel));
  }
  if (command) {
    const { data } = await client.call((sdk, options) => sdk.command.list({ location }, options));
    checkKnown(
      'command',
      command,
      data.map(({ name }) => name),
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

export function parseModel(model: string) {
  const [providerID, ...rest] = model.split('/');
  const id = rest.join('/');
  if (!providerID || !id) throw badRequest(`Invalid model "${model}"`, 'Pass it as "provider/model"');
  return { providerID, id };
}

/** Sends a prompt that was checked, and returns once the coding agent has started on it. */
export async function sendPrompt(client: OpencodeApi, session: SessionInfo, input: PromptInput) {
  const { id: sessionID } = session;
  const { command, prompt, agent, model } = input;
  if (agent && agent !== session.agent) {
    await client.call((sdk, options) => sdk.session.switchAgent({ sessionID, agent }, options));
  }
  if (model) {
    const request = { sessionID, model: parseModel(model) };
    await client.call((sdk, options) => sdk.session.switchModel(request, options));
  }
  const isWorking = async () => (await getActive(client)).has(sessionID);
  const newestPrompt = async () => (await getNewest(client, sessionID, 1, 'user'))[0]?.id;
  const [queued, previous] = [await isWorking(), await newestPrompt()];
  await client.callOnce(async (sdk, options) => {
    if (command) await sdk.session.command({ sessionID, name: command, text: prompt }, options);
    else await sdk.session.prompt({ sessionID, text: prompt }, options);
  });
  if (queued) return { queued };

  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await isWorking()) || (await newestPrompt()) !== previous) return { queued };
    await client.pause(100);
  }
  throw new ToolError({
    reason: 'NotStarted',
    message: 'opencode accepted the prompt but did not start working on it. Its log has the reason.',
  });
}

/** Stops what a session and its subagents are doing, if anything. */
export async function stopSession(client: OpencodeApi, sessionID: string): Promise<void> {
  const family = familyOf(client, sessionID);
  const deadline = Date.now() + STOP_TIMEOUT_MS;
  let quietSince: number | undefined;
  let interrupted = false;
  while (true) {
    const active = await family.active();
    if (active.length > 0) {
      if (Date.now() > deadline) {
        throw new ToolError({ reason: 'Timeout', message: 'The session did not stop in time' });
      }
      const stop = (id: string) =>
        client.call((sdk, options) => sdk.session.interrupt({ sessionID: id }, options));
      await Promise.all(active.map(stop));
      interrupted = true;
      quietSince = undefined;
    } else {
      // A subagent that was stopped reports that to its parent, which starts working again because
      // of it. So look often, to stop that before it has any effect, and until nothing follows.
      quietSince ??= Date.now();
      if (!interrupted || Date.now() - quietSince >= SETTLE_MS) return;
    }
    await client.pause(50);
  }
}
