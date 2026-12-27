import { type CommandInput, type CommandResult, runCommand as run } from '@agent-tools/opencode/api';
import { connect, type OpencodeDeps } from './deps.js';

export interface RunCommandInput extends CommandInput {
  signal?: AbortSignal | undefined;
}

/** Runs a command on the server and returns once it has ended, whether it worked or not. */
export const runCommand = (
  deps: OpencodeDeps,
  { signal, ...input }: RunCommandInput,
): Promise<CommandResult> => run(connect(deps, signal), input);
