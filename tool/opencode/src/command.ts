import { ToolError } from '@agent-tools/core';
import type { OpencodeApi } from './client.js';

const POLL_MS = 200;

export interface CommandInput {
  /** The program and its arguments. They reach it as they are, without a shell changing them. */
  command: readonly [string, ...string[]];
  /** Absolute path on the server to run it in. */
  directory?: string | undefined;
  env?: Record<string, string> | undefined;
  /** Defaults to 2 minutes. */
  timeoutSeconds?: number | undefined;
}

export interface CommandResult {
  exitCode: number;
  /** What it wrote to stdout and stderr. */
  output: string;
}

/** Runs a command on the server and returns once it has ended, whether it worked or not. */
export async function runCommand(api: OpencodeApi, input: CommandInput): Promise<CommandResult> {
  const { command, directory: cwd, env = {}, timeoutSeconds = 120 } = input;
  const variables = Object.entries(env).map(([name, value]) => `${name}=${value}`);
  const words = variables.length > 0 ? ['env', ...variables, ...command] : command;
  const request = { command: words.map(quote).join(' '), cwd, timeout: timeoutSeconds * 1_000 };
  // Without a location: naming one makes opencode load it, and run the plugins it finds there.
  const { data: shell } = await api.callOnce((client, options) => client.shell.create(request, options));
  const { id } = shell;
  try {
    while (true) {
      const { data } = await api.call((client, options) => client.shell.get({ id }, options));
      if (data.status === 'exited') return { exitCode: data.exit ?? -1, output: await readOutput(api, id) };
      if (data.status !== 'running') {
        const output = (await readOutput(api, id)).trim().slice(-1_000);
        throw new ToolError({
          reason: data.status === 'timeout' ? 'Timeout' : 'CommandFailed',
          message: `"${command.slice(0, 2).join(' ')}" was stopped (${data.status})${output && `: ${output}`}`,
        });
      }
      await api.pause(POLL_MS);
    }
  } finally {
    // If it is still running, this stops it. That also has to work after the caller has aborted,
    // and what happened before matters more than an error from this.
    const detached = api.withSignal(undefined);
    await detached.callOnce((client, options) => client.shell.remove({ id }, options)).catch(() => {});
  }
}

async function readOutput(api: OpencodeApi, id: string): Promise<string> {
  let output = '';
  let cursor = 0;
  while (true) {
    const { data } = await api.call((client, options) => client.shell.output({ id, cursor }, options));
    output += data.output;
    if (data.cursor >= data.size || data.cursor <= cursor) return output;
    cursor = data.cursor;
  }
}

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;

const GIT_ENV = {
  // Nobody is there to type a password or to confirm a host key, so fail instead of waiting for it.
  GIT_TERMINAL_PROMPT: '0',
  SSH_ASKPASS: 'false',
  SSH_ASKPASS_REQUIRE: 'force',
};

/** Runs a shell script that uses Git. The arguments are `$1` and so on. */
export const runGitScript = (api: OpencodeApi, script: string, args: string[], timeoutSeconds?: number) =>
  runCommand(api, { command: ['sh', '-c', script, 'sh', ...args], env: GIT_ENV, timeoutSeconds });

/** Runs Git in a directory and returns its output without surrounding whitespace. */
export async function git(api: OpencodeApi, directory: string, ...args: string[]): Promise<string> {
  const { exitCode, output } = await runCommand(api, {
    command: ['git', '-C', directory, ...args],
    env: GIT_ENV,
    timeoutSeconds: 600,
  });
  if (exitCode === 0) return output.trim();
  throw new ToolError({
    reason: 'GitFailed',
    message: `git ${args[0]} exited with code ${exitCode}: ${output.trim().slice(-1_000)}`,
  });
}
