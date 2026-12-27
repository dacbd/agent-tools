import { pollUntil, ToolError } from '@agent-tools/core';
import type { OpencodeApi } from '@agent-tools/opencode/api';

export interface CloneTarget {
  url: string;
  /** Where to clone to. */
  directory: string;
  /**
   * The home directory on the server. Terminals belong to the directory they were started for,
   * so clones are always started for this one, where other callers can find them.
   */
  home: string;
  timeoutSeconds: number;
}

const ENV = {
  // Nobody is there to type a password or to confirm a host key, so fail instead of waiting for it.
  GIT_TERMINAL_PROMPT: '0',
  SSH_ASKPASS: 'false',
  SSH_ASKPASS_REQUIRE: 'force',
};

/**
 * Runs `git clone` on the server and returns once it has ended, whether it
 * worked or not. opencode has no call for this, but its terminals can run a
 * program directly, without a shell.
 */
export async function runClone(api: OpencodeApi, target: CloneTarget): Promise<void> {
  const ptyID = await startClone(api, target);
  try {
    // There is an event with the exit code, but it does not always arrive when the server is busy.
    await waitForClones(api, target);
  } catch (error) {
    await stopClone(api, ptyID, target.home);
    throw error;
  }
}

async function startClone(api: OpencodeApi, { url, directory, home }: CloneTarget): Promise<string> {
  const request = {
    directory: home,
    cwd: home,
    title: `Cloning to ${directory}`,
    command: 'git',
    args: ['clone', '--', url, directory],
    env: ENV,
  };
  try {
    return (await api.call((sdk, options) => sdk.pty.create(request, options))).id;
  } catch (error) {
    if (!(error instanceof ToolError) || error.details.reason !== 'UnknownError') throw error;
    throw new ToolError({
      ...error.details,
      reason: 'CloneFailed',
      message: 'The server could not run git',
      hint: 'Git has to be installed on the server. Its log has the reason',
    });
  }
}

/** Git deletes what it has cloned so far when it is stopped. */
async function stopClone(api: OpencodeApi, ptyID: string, directory: string): Promise<void> {
  // This also has to work after the caller has aborted. The error that led here matters more than one from this.
  const detached = api.withSignal(undefined);
  await detached.call((sdk, options) => sdk.pty.remove({ ptyID, directory }, options)).catch(() => {});
}

/** Waits until nobody is cloning to the directory. */
export async function waitForClones(api: OpencodeApi, target: CloneTarget): Promise<void> {
  const { directory, home, timeoutSeconds } = target;
  const { done } = await pollUntil(timeoutSeconds, api.signal, async () => {
    const terminals = await api.call((sdk, options) => sdk.pty.list({ directory: home }, options));
    const cloning = terminals.some(
      ({ command, args, status }) =>
        status === 'running' && command === 'git' && args[0] === 'clone' && args.at(-1) === directory,
    );
    return { done: !cloning };
  });
  if (!done) {
    throw new ToolError({
      reason: 'Timeout',
      message: `Cloning to "${directory}" took too long`,
      hint: 'Allow more time with cloneTimeoutSeconds',
    });
  }
}
