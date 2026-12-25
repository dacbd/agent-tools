import type { Message, Part, Session, SnapshotFileDiff } from '@opencode-ai/sdk/v2/client';

const MAX_TEXT = 20_000;
const MAX_FIELD = 500;
const MAX_OUTPUT = 5_000;
export const MAX_PATCHES = 50_000;

export interface MessageWithParts {
  info: Message;
  parts: Part[];
}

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

export function presentSession({ id, title, directory, parentID, agent, model, time }: Session) {
  return {
    sessionID: id,
    title,
    directory,
    ...(parentID && { parentID }),
    ...(agent && { agent }),
    ...(model && { model: `${model.providerID}/${model.id}` }),
    createdAt: date(time.created),
    updatedAt: date(time.updated),
    ...(time.archived && { archivedAt: date(time.archived) }),
  };
}

export function textOf({ parts }: MessageWithParts): string {
  const texts = parts.flatMap((part) =>
    part.type === 'text' && !part.synthetic && !part.ignored && part.text ? [part.text] : [],
  );
  return shorten(texts.join('\n\n'), MAX_TEXT);
}

export function presentError(error: { name: string; data: object }): string {
  // Provider errors also carry the response with its headers, which are of no use to an agent.
  const { message } = error.data as { message?: string };
  return message ? shorten(message, MAX_OUTPUT) : error.name;
}

export function presentMessage(message: MessageWithParts, includeOutput: boolean) {
  const { info, parts } = message;
  const text = textOf(message);
  const tools = parts.flatMap((part) => (part.type === 'tool' ? [presentToolCall(part, includeOutput)] : []));
  return {
    messageID: info.id,
    role: info.role,
    agent: info.agent,
    createdAt: date(info.time.created),
    ...(text && { text }),
    ...(tools.length > 0 && { tools }),
    ...(info.role === 'assistant' && info.error && { error: presentError(info.error) }),
  };
}

function presentToolCall({ tool, state }: Extract<Part, { type: 'tool' }>, includeOutput: boolean) {
  return {
    tool,
    status: state.status,
    input: shortenAll(state.input),
    ...(state.status === 'error' && { error: shorten(state.error, MAX_OUTPUT) }),
    ...(state.status === 'completed' && includeOutput && { output: shorten(state.output, MAX_OUTPUT) }),
  };
}

/** Lists changed files with their patches, as far as those fit. */
export function presentDiffs(
  diffs: SnapshotFileDiff[],
  file: string | undefined,
  budget = { left: MAX_PATCHES },
) {
  return diffs
    .filter((diff) => !file || diff.file === file)
    .map(({ file: path, status, additions, deletions, patch = '' }) => {
      const change = { file: path, status, additions, deletions };
      // Asking for one file is the way to see a patch that was left out, so that one is cut instead.
      if (file) return { ...change, patch: shorten(patch, MAX_PATCHES) };
      if (patch.length > budget.left) return { ...change, patchOmitted: true };
      budget.left -= patch.length;
      return { ...change, patch };
    });
}
