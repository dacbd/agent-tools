import { badRequest, ToolError } from '@agent-tools/core';
import { getStatuses, isBusy, OpencodeApi } from '@agent-tools/opencode/api';
import { findKnownCheckout, hasCheckout } from './checkout.js';
import { type CloneTarget, runClone, waitForClones } from './clone.js';
import type { OpencodeDeps } from './deps.js';
import { checkRepo, githubUrl } from './remote.js';

export interface EnsureProjectInput {
  /** As `owner/name`. */
  repo: string;
  signal?: AbortSignal | undefined;
}

export interface CodeProject {
  repo: string;
  /** Absolute path on the server, to start sessions and worktrees in. */
  directory: string;
  /** ID of the project in opencode. Several clones of a repository share one. */
  projectID: string;
  /** Whether the repository was cloned during this call, be it by this one or by another at the same time. */
  cloned: boolean;
}

/**
 * Returns the project of a repository on the opencode server, and clones the
 * repository first if it is not there yet. An existing clone is used as it is:
 * it is not updated, and may have another branch checked out or uncommitted changes.
 */
export async function ensureProject(
  deps: OpencodeDeps,
  { repo, signal }: EnsureProjectInput,
): Promise<CodeProject> {
  checkRepo(repo);
  const { client, remoteUrl = githubUrl, cloneTimeoutSeconds = 600 } = deps;
  const api = new OpencodeApi(client, signal);
  const { home } = await api.call((sdk, options) => sdk.path.get({}, options));
  const root = (deps.root ?? `${home}/projects`).replace(/[\\/]+$/, '');
  if (!/^(\/|[A-Za-z]:[\\/])/.test(`${root}/`)) throw badRequest(`root "${root}" is not an absolute path`);
  const target: CloneTarget = {
    url: remoteUrl(repo),
    directory: `${root}/${repo}`,
    home,
    timeoutSeconds: cloneTimeoutSeconds,
  };

  const existing = await findExisting(api, repo, target);
  if (!existing) await clone(api, repo, target);
  const directory = existing ?? target.directory;
  return { repo, directory, projectID: await openProject(api, directory), cloned: !existing };
}

async function findExisting(api: OpencodeApi, repo: string, target: CloneTarget) {
  await waitForClones(api, target);
  // Before anything else, so that the same clone is found every time.
  if (await hasCheckout(api, target.directory, target.url)) return target.directory;
  return findKnownCheckout(api, repo, target.url);
}

async function clone(api: OpencodeApi, repo: string, target: CloneTarget): Promise<void> {
  // If another call starts at the same moment, Git refuses the second clone, and this waits for the first.
  const exitCode = await runClone(api, target);
  if (await hasCheckout(api, target.directory, target.url)) return;
  throw new ToolError({
    reason: 'CloneFailed',
    message: `The server could not clone ${repo}: git exited with code ${exitCode}`,
    hint: 'Usually the repository does not exist or the server has no access to it. Run git clone as the user of the server to see the reason',
  });
}

/** Has opencode register a directory as a project, and returns the ID. */
async function openProject(api: OpencodeApi, directory: string): Promise<string> {
  const current = () => api.call((sdk, options) => sdk.project.current({ directory }, options));
  const { id } = await current();
  if (id !== 'global') return id;
  // The directory was used before it was cloned to, and opencode still takes it for one without Git.
  // Reloading it ends the sessions that are working in it.
  if (Object.values(await getStatuses(api, directory)).some(isBusy)) return id;
  await api.call((sdk, options) => sdk.instance.dispose({ directory }, options));
  return (await current()).id;
}
