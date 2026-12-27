import { badRequest, ToolError } from '@agent-tools/core';
import type { FormField } from '@opencode/client';
import type { OpencodeApi } from '../client.js';
import { defineTool, sessionID, ToolMode, z } from '../define.js';
import { questionsOf } from '../session.js';

// A subagent has a session of its own, and what it asks for has to be answered there.
const askingSession = sessionID.describe('ID of the session that asked, as shown with the request');

const permissionID = z
  .string()
  .startsWith('per_')
  .describe('ID of the permission the session is waiting for');

export const answer = defineTool({
  // An answer can be any text, so it can make the coding agent do as much as a prompt.
  mode: ToolMode.Create,
  description: 'Answer the questions a coding agent asked, after which it continues.',
  input: z.object({
    sessionID: askingSession,
    questionID: z.string().startsWith('frm_').describe('ID of the questions the session is waiting for'),
    answers: z
      .array(z.array(z.string().min(1)).min(1))
      .min(1)
      .describe('For each question, the labels of the chosen options or an answer in your own words'),
  }),
  async run({ sessionID, questionID, answers }, { client }) {
    const forms = await client.call((sdk, options) => sdk.session.form.list({ sessionID }, options));
    const form = forms.find(({ id }) => id === questionID);
    if (!form) throw notWaiting(questionID);
    const fields = questionsOf(form);
    if (fields.length !== answers.length) {
      throw badRequest(`Expected ${fields.length} answers, one for each question`);
    }
    const answer = Object.fromEntries(
      fields.map((field, index) => [field.key, toValue(field, answers[index] ?? [])]),
    );
    const request = { sessionID, formID: questionID, answer };
    await client.callOnce((sdk, options) => sdk.session.form.reply(request, options));
    return { answered: questionID };
  },
});

function toValue({ type }: FormField, answers: string[]): string | number | boolean | string[] {
  const text = answers.join(', ');
  switch (type) {
    case 'multiselect':
      return answers;
    case 'number':
    case 'integer':
      if (!Number.isFinite(Number(text))) throw badRequest(`"${text}" is not a number`);
      return Number(text);
    case 'boolean':
      if (!/^(true|false)$/.test(text)) throw badRequest('Answer with "true" or "false"');
      return text === 'true';
    default:
      return text;
  }
}

export const reject = defineTool({
  mode: ToolMode.Create,
  description:
    'Refuse what a coding agent asked permission for, and tell it what to do instead. It continues with that. Also refuses its other pending requests.',
  input: z.object({
    sessionID: askingSession,
    permissionID,
    message: z.string().min(1).describe('Why not, or what to do instead'),
  }),
  async run({ sessionID, permissionID, message }, { client }) {
    await reply(client, sessionID, permissionID, 'reject', message);
    return { rejected: permissionID };
  },
});

export const approve = defineTool({
  mode: ToolMode.Destructive,
  description:
    'Allow what a coding agent asked permission for, this one time. opencode asks for things its owner wanted to be checked, so look closely at the details of the request.',
  input: z.object({ sessionID: askingSession, permissionID }),
  async run({ sessionID, permissionID }, { client }) {
    // Not "always", which would also apply to everyone else's sessions in the project.
    await reply(client, sessionID, permissionID, 'once');
    return { approved: permissionID };
  },
});

async function reply(
  client: OpencodeApi,
  sessionID: string,
  requestID: string,
  decision: 'once' | 'reject',
  message?: string,
) {
  const request = { sessionID, requestID, decision, message };
  try {
    await client.callOnce((sdk, options) => sdk.permission.reply(request, options));
  } catch (error) {
    if (error instanceof ToolError && error.details.code === 404) throw notWaiting(requestID);
    throw error;
  }
}

function notWaiting(id: string): ToolError {
  return new ToolError({
    code: 404,
    reason: 'NotFound',
    message: `The session is not waiting for "${id}"`,
    hint: 'It may have been answered already. opencode_session_get shows what the session is waiting for',
  });
}
