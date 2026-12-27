import { randomUUID } from 'node:crypto';
import { badRequest, ToolError } from '@agent-tools/core';
import { type OpencodeApi, runCommand, runGitScript } from '@agent-tools/opencode/api';
import type { OpencodeDeps } from './deps.js';
import { checkRepo, githubUrl, isSameRemote } from './remote.js';

/** A clone of a repository on the server. */
export interface Checkout {
  repo: string;
  /** Absolute path on the server. */
  directory: string;
  /** Whether the repository was cloned during this call, be it by this one or by another at the same time. */
  cloned: boolean;
}

export async function getRoot(api: OpencodeApi, { root }: OpencodeDeps): Promise<string> {
  const path = root ?? `${await getHome(api)}/projects`;
  if (!path.startsWith('/')) throw badRequest(`root "${path}" is not an absolute path`);
  return path.replace(/\/+$/, '');
}

async function getHome(api: OpencodeApi): Promise<string> {
  const { output } = await runCommand(api, { command: ['sh', '-c', 'printf %s "$HOME"'] });
  return output;
}

/**
 * Finds the clone of a repository, or clones it. This does not open it in opencode, which would
 * run the plugins and MCP servers that the repository configures.
 */
export async function ensureCheckout(api: OpencodeApi, deps: OpencodeDeps, repo: string): Promise<Checkout> {
  checkRepo(repo);
  const { remoteUrl = githubUrl, cloneTimeoutSeconds = 600 } = deps;
  const url = remoteUrl(repo);
  const root = await getRoot(api, deps);
  const directory = `${root}/${repo}`;
  // Before anything else, so that the same clone is found every time.
  if (await hasCheckout(api, directory, url)) return { repo, directory, cloned: false };
  const known = await findKnownCheckout(api, repo, url);
  if (known) return { repo, directory: known, cloned: false };
  await clone(api, { repo, url, root, directory, timeoutSeconds: cloneTimeoutSeconds });
  return { repo, directory, cloned: true };
}

const INSPECT = `
command -v git > /dev/null || exit 1
if [ -z "$(ls -A "$1" 2> /dev/null)" ]; then
  # Listing a file shows its name, so this is an empty directory, or nothing at all.
  echo nothing
elif [ -e "$1/.git" ] && url=$(git -C "$1" config --local --get remote.origin.url); then
  # Git writes the index last, so without it the files are not all there.
  [ -f "$(git -C "$1" rev-parse --absolute-git-dir)/index" ] && echo clone || echo incomplete
  printf %s "$url"
else
  echo other
fi`;

/**
 * Tells whether a directory has a finished clone of the repository at `url`.
 * Returns false if there is nothing yet, and throws if something else is there.
 */
async function hasCheckout(api: OpencodeApi, directory: string, url: string): Promise<boolean> {
  const { exitCode, output } = await runGitScript(api, INSPECT, [directory]);
  if (exitCode !== 0) {
    throw new ToolError({ reason: 'GitFailed', message: 'Git has to be installed on the server' });
  }
  const [state, origin = ''] = output.split('\n');
  if (state === 'nothing') return false;
  if (state === 'other' || !isSameRemote(origin, url)) {
    throw new ToolError({
      reason: 'Conflict',
      message: `"${directory}" exists on the server, but is not a clone of the repository`,
      hint: 'Move it away, or have repositories cloned to another root',
    });
  }
  if (state === 'clone') return true;
  throw new ToolError({
    reason: 'Incomplete',
    message: `The clone in "${directory}" has no files checked out`,
    hint: 'If the repository has no commits yet, add one. Otherwise delete the directory on the server and try again',
  });
}

/** Finds a clone among the projects that were opened on the server before. */
async function findKnownCheckout(api: OpencodeApi, repo: string, url: string): Promise<string | undefined> {
  const nameOf = (path: string) => path.split(/[\\/]/).at(-1)?.toLowerCase();
  const projects = await api.call((sdk, options) => sdk.project.list({}, options));
  const candidates = projects
    .toSorted((a, b) => b.time.updated - a.time.updated)
    .filter(({ canonical }) => nameOf(canonical) === nameOf(repo));
  for (const { canonical } of candidates) {
    try {
      if (await hasCheckout(api, canonical, url)) return canonical;
    } catch (error) {
      if (!(error instanceof ToolError) || !['Conflict', 'Incomplete'].includes(error.details.reason ?? '')) {
        throw error;
      }
      // Not a usable clone of this repository, which is fine here.
    }
  }
  return undefined;
}

// Moving it into place at the end means that nobody sees an unfinished clone, and that of several callers
// at the same time one wins. Not every system has -T, which keeps it from being moved into the other clone.
const CLONE = `
git clone --quiet -- "$1" "$2" || exit
mkdir -p "$(dirname "$3")" && rmdir "$3" 2> /dev/null
mv -T "$2" "$3" 2> /dev/null || { [ ! -e "$3" ] && mv "$2" "$3"; }`;

interface CloneTarget {
  repo: string;
  url: string;
  root: string;
  directory: string;
  timeoutSeconds: number;
}

async function clone(api: OpencodeApi, target: CloneTarget): Promise<void> {
  const { repo, url, root, directory, timeoutSeconds } = target;
  const temporary = `${root}/.clone-${randomUUID()}`;
  try {
    const { exitCode, output } = await runGitScript(api, CLONE, [url, temporary, directory], timeoutSeconds);
    if (await hasCheckout(api, directory, url)) return;
    throw new ToolError({
      reason: 'CloneFailed',
      message: `The server could not clone ${repo} (exit code ${exitCode}): ${output.trim().slice(-1_000)}`,
      hint: 'Usually the repository does not exist or the server has no access to it',
    });
  } catch (error) {
    if (!(error instanceof ToolError) || error.details.reason !== 'Timeout') throw error;
    throw new ToolError({
      reason: 'Timeout',
      message: `Cloning ${repo} took too long`,
      hint: 'Allow more time with cloneTimeoutSeconds',
    });
  } finally {
    // Whatever is left if it was stopped or if another caller was faster.
    await runCommand(api.withSignal(undefined), { command: ['rm', '-rf', '--', temporary] }).catch(() => {});
  }
}
