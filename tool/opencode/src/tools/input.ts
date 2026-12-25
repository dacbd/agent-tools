import { badRequest, ToolError } from '@agent-tools/core';
import type { OpencodeApi } from '../client.js';
import { defineTool, sessionID, ToolMode, z } from '../define.js';
import { getSession } from '../session.js';

const permissionID = z
  .string()
  .startsWith('per_')
  .describe('ID of the permission the session is waiting for');

export const answer = defineTool({
  // An answer can be any text, so it can make the coding agent do as much as a prompt.
  mode: ToolMode.Create,
  description: 'Answer the questions a coding agent asked, after which it continues.',
  input: z.object({
    sessionID,
    questionID: z.string().startsWith('que_').describe('ID of the questions the session is waiting for'),
    answers: z
      .array(z.array(z.string().min(1)).min(1))
      .min(1)
      .describe('For each question, the labels of the chosen options or an answer in your own words'),
  }),
  async run({ sessionID, questionID, answers }, { client }) {
    const { directory } = await getSession(client, sessionID);
    const requests = await client.call((sdk, options) => sdk.question.list({ directory }, options));
    const request = requests.find(({ id }) => id === questionID);
    if (!request) throw notWaiting(questionID);
    if (request.questions.length !== answers.length) {
      throw badRequest(`Expected ${request.questions.length} answers, one for each question`);
    }
    await client.call((sdk, options) =>
      sdk.question.reply({ requestID: questionID, directory, answers }, options),
    );
    return { answered: questionID };
  },
});

export const reject = defineTool({
  mode: ToolMode.Create,
  description:
    'Refuse what a coding agent asked permission for, and tell it what to do instead. It continues with that. Also refuses its other pending requests.',
  input: z.object({
    sessionID,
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
  input: z.object({ sessionID, permissionID }),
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
  reply: 'once' | 'reject',
  message?: string,
) {
  const { directory } = await getSession(client, sessionID);
  try {
    await client.call((sdk, options) =>
      sdk.permission.reply({ requestID, directory, reply, message }, options),
    );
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
