import type {
  FileDiffInfo,
  ModelRef,
  SessionInfo,
  SessionMessageAssistant,
  SessionMessageAssistantTool,
  SessionMessageInfo,
} from '@opencode/client';

const MAX_TEXT = 20_000;
const MAX_FIELD = 500;
const MAX_OUTPUT = 5_000;
export const MAX_PATCHES = 50_000;

export const date = (time: number) => new Date(time).toISOString();

export function shorten(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}… (${text.length - max} more characters)`;
}

/** Shortens every string in a JSON value, for inputs that can contain whole files. */
export function shortenAll(value: unknown, max = MAX_FIELD): unknown {
  if (typeof value === 'string') return shorten(value, max);
  if (Array.isArray(value)) return value.map((item) => shortenAll(item, max));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shortenAll(item, max)]));
}

export const presentModel = ({ providerID, id }: ModelRef) => `${providerID}/${id}`;

export function presentSession({ id, title, location, parentID, agent, model, time }: SessionInfo) {
  return {
    sessionID: id,
    ...(title && { title }),
    directory: location.directory,
    ...(parentID && { parentID }),
    ...(agent && { agent }),
    ...(model && { model: presentModel(model) }),
    createdAt: date(time.created),
    updatedAt: date(time.updated),
    ...(time.archived && { archivedAt: date(time.archived) }),
  };
}

export function replyOf({ content }: SessionMessageAssistant): string {
  const texts = content.flatMap((part) => (part.type === 'text' && part.text.trim() ? [part.text] : []));
  return shorten(texts.join('\n\n'), MAX_TEXT);
}

export const presentError = ({ type, message }: { type: string; message: string }) =>
  message ? shorten(message, MAX_OUTPUT) : type;

/** Returns undefined for messages that are only of use to opencode itself. */
export function presentMessage(message: SessionMessageInfo, includeOutput: boolean) {
  const common = { messageID: message.id, role: message.type, createdAt: date(message.time.created) };
  switch (message.type) {
    case 'user':
    // Such as the result of a subagent.
    case 'synthetic':
      return { ...common, text: shorten(message.text, MAX_TEXT) };
    case 'shell':
      return {
        ...common,
        command: shorten(message.command, MAX_FIELD),
        ...(includeOutput && message.output && { output: shorten(message.output.output, MAX_OUTPUT) }),
      };
    case 'assistant': {
      const text = replyOf(message);
      const tools = message.content.flatMap((part) =>
        part.type === 'tool' ? [presentToolCall(part, includeOutput)] : [],
      );
      return {
        ...common,
        agent: message.agent,
        ...(text && { text }),
        ...(tools.length > 0 && { tools }),
        ...(message.error && { error: presentError(message.error) }),
      };
    }
    default:
      return undefined;
  }
}

function presentToolCall({ name, state }: SessionMessageAssistantTool, includeOutput: boolean) {
  const output =
    state.status === 'completed' && includeOutput
      ? state.content.map((part) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n')
      : undefined;
  return {
    tool: name,
    status: state.status,
    input: shortenAll(state.input),
    ...(state.status === 'error' && { error: presentError(state.error) }),
    ...(output !== undefined && { output: shorten(output, MAX_OUTPUT) }),
  };
}

/** Lists changed files with their patches, as far as those fit. */
export function presentDiffs(
  diffs: readonly FileDiffInfo[],
  file: string | undefined,
  budget = { left: MAX_PATCHES },
) {
  return diffs
    .filter((diff) => !file || diff.file === file)
    .map(({ file: path, status, additions, deletions, patch }) => {
      const change = { file: path, status, additions, deletions };
      // Asking for one file is the way to see a patch that was left out, so that one is cut instead.
      if (file) return { ...change, patch: shorten(patch, MAX_PATCHES) };
      if (patch.length > budget.left) return { ...change, patchOmitted: true };
      budget.left -= patch.length;
      return { ...change, patch };
    });
}
