import { badRequest, ToolError } from '@agent-tools/core';
import {
  getNewest,
  getSession,
  getState,
  type OpencodeApi,
  type SessionState,
  sendPrompt,
  stopSession,
} from '@agent-tools/opencode/api';
import { connect, type OpencodeDeps } from './deps.js';

const POLL_MS = 1_000;

export interface RunPromptInput {
  sessionID: string;
  prompt: string;
  /** Aborting also stops the session. */
  signal?: AbortSignal | undefined;
}

/**
 * Gives a session a prompt, waits until it and its subagents are done, and returns its last reply in
 * full. Throws if the session did not finish, and never leaves it working.
 *
 * This is for work that nobody watches: permissions that the coding agent asks for are refused, and
 * its questions are dismissed, after which it goes on without them.
 */
export async function runPrompt(
  deps: OpencodeDeps,
  { sessionID, prompt, signal }: RunPromptInput,
): Promise<string> {
  if (!prompt.trim()) throw badRequest('prompt must not be empty');
  const api = connect(deps, signal);
  const session = await getSession(api, sessionID);
  try {
    await sendPrompt(api, session, { prompt });
    while (true) {
      const { state, error, note, permissions = [], questions = [] } = await getState(api, session);
      if (state === 'finished') return await getReply(api, sessionID);
      if (state === 'needs_input') await refuse(api, permissions, questions);
      else if (state !== 'working') {
        throw new ToolError({
          reason: state === 'failed' ? 'SessionFailed' : 'SessionStopped',
          message: error ?? note ?? 'The session stopped before it was done',
        });
      }
      await api.pause(POLL_MS);
    }
  } catch (error) {
    // That also has to work after the caller has aborted, and what happened before matters more.
    await stopSession(api.withSignal(undefined), sessionID).catch(() => {});
    throw error;
  }
}

async function refuse(
  api: OpencodeApi,
  permissions: NonNullable<SessionState['permissions']>,
  questions: NonNullable<SessionState['questions']>,
): Promise<void> {
  const message = 'Nobody is there to answer. Go on without it, and mention it in your reply.';
  await Promise.all([
    ...permissions.map(({ sessionID, permissionID: requestID }) => {
      const request = { sessionID, requestID, decision: 'reject' as const, message };
      return ignoreMissing(api.callOnce((sdk, options) => sdk.permission.reply(request, options)));
    }),
    ...questions.map(({ sessionID, questionID: formID }) =>
      ignoreMissing(
        api.callOnce((sdk, options) => sdk.session.form.cancel({ sessionID, formID, message }, options)),
      ),
    ),
  ]);
}

/** Someone else may have answered in the meantime. */
async function ignoreMissing(call: Promise<unknown>): Promise<void> {
  try {
    await call;
  } catch (error) {
    const settled = ['PermissionNotFoundError', 'FormNotFoundError', 'FormAlreadySettledError'];
    if (!(error instanceof ToolError) || !settled.includes(error.details.reason ?? '')) throw error;
  }
}

async function getReply(api: OpencodeApi, sessionID: string): Promise<string> {
  const [message] = await getNewest(api, sessionID, 1, 'assistant');
  return message?.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n') ?? '';
}
