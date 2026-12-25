import { inject } from 'vitest';
import { connect, toolCaller } from '../helpers.js';
import { type Step, script } from './model.js';
import { createProject } from './server.js';

/** A project of its own, and all tools connected to the server. */
export async function setupProject(name: string) {
  const client = connect(inject('url'), inject('password'));
  const directory = await createProject(inject('projects'), name);
  const { call, ok, fail } = toolCaller({ client });

  const wait = async (sessionID: string) => {
    const { sessions, timedOut } = await ok('opencode_session_wait', {
      sessionIDs: [sessionID],
      timeoutSeconds: 15,
    });
    if (timedOut) throw new Error('The session did not finish');
    return sessions[0];
  };
  return {
    client,
    directory,
    call,
    ok,
    fail,
    wait,
    /** Starts a session that takes the given steps, and returns its ID. */
    async start(steps: Step[], input: Record<string, unknown> = {}): Promise<string> {
      const prompt = script(...steps);
      const { sessionID } = await ok('opencode_session_start', { directory, prompt, ...input });
      return sessionID;
    },
    /** Creates a session in which the coding agent has to ask before it runs commands. */
    async startRestricted(steps: Step[]): Promise<string> {
      const permission = [{ permission: 'bash', pattern: '*', action: 'ask' as const }];
      const { data } = await client.session.create({ directory, permission });
      if (!data) throw new Error('No session was created');
      await ok('opencode_session_prompt', { sessionID: data.id, prompt: script(...steps) });
      return data.id;
    },
  };
}
