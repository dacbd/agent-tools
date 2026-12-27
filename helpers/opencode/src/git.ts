import { randomUUID } from 'node:crypto';
import { badRequest } from '@agent-tools/core';
import { git, type OpencodeApi, runGitScript } from '@agent-tools/opencode/api';
import { connect, type OpencodeDeps } from './deps.js';

export interface GitInput {
  /** Absolute path on the server. */
  directory: string;
  args: readonly [string, ...string[]];
  signal?: AbortSignal | undefined;
}

/** Runs Git on the server and returns what it printed, without surrounding whitespace. */
export const runGit = (deps: OpencodeDeps, { directory, args, signal }: GitInput): Promise<string> =>
  git(connect(deps, signal), directory, ...args);

export interface FetchCommitInput {
  /** Absolute path of a clone on the server. */
  directory: string;
  /** A branch, tag, commit SHA, or something like `pull/1/head`. `HEAD` is the default branch. */
  ref: string;
  signal?: AbortSignal | undefined;
}

/** Fetches a commit from the remote and returns its SHA. The branches of the clone stay as they are. */
export const fetchCommit = (deps: OpencodeDeps, { directory, ref, signal }: FetchCommitInput) =>
  fetchInto(connect(deps, signal), directory, ref);

export async function fetchInto(api: OpencodeApi, directory: string, ref: string): Promise<string> {
  // It becomes part of a refspec, in which some characters have a meaning.
  if (!/^\w[\w./@+#-]*$/.test(ref) || ref.includes('..')) throw badRequest(`Invalid ref "${ref}"`);
  // A name of its own, because others may be fetching to the same clone.
  const target = `refs/agent-tools/${randomUUID()}`;
  const flags = ['--quiet', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', '--refmap='];
  await git(api, directory, 'fetch', ...flags, 'origin', `+${ref}:${target}`);
  const commit = await git(api, directory, 'rev-parse', '--verify', `${target}^{commit}`);
  await git(api, directory, 'update-ref', '-d', target);
  return commit;
}

// A link could lead a coding agent that may only read this directory to any other file on the server.
const REPLACE_LINKS = `
find "$1" -type l -exec sh -c '
  for link; do
    target=$(readlink "$link") && rm "$link" && printf %s "$target" > "$link" || exit
  done
' sh {} +`;

/** Checks out a commit in a new directory, with symbolic links replaced by files that say where they led. */
export async function checkOutForReading(
  api: OpencodeApi,
  clone: string,
  { directory, commit }: { directory: string; commit: string },
): Promise<void> {
  await git(api, clone, 'worktree', 'add', '--quiet', '--detach', directory, commit);
  const { exitCode, output } = await runGitScript(api, REPLACE_LINKS, [directory]);
  if (exitCode !== 0) throw new Error(`Could not replace the links in "${directory}": ${output}`);
}
