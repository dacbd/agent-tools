import { badRequest } from '@agent-tools/core';

export const githubUrl = (repo: string) => `https://github.com/${repo}.git`;

/** Checks a name that becomes part of a path and a URL. More than two parts are for GitLab's subgroups. */
export function checkRepo(repo: string): void {
  const parts = repo.split('/');
  const valid = parts.length >= 2 && parts.every((part) => /^(?![.-]+$)(?!-)[\w.-]+$/.test(part));
  if (!valid || repo.endsWith('.git')) {
    throw badRequest(`Invalid repository "${repo}"`, 'Pass it as "owner/name"');
  }
}

/** The URL of the remote "origin" in the contents of `.git/config`. */
export function originOf(config: string): string | undefined {
  const lines = config.split(/\r?\n/).map((line) => line.trim());
  const start = lines.indexOf('[remote "origin"]');
  if (start === -1) return undefined;
  const length = lines.slice(start + 1).findIndex((line) => line.startsWith('['));
  const section = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
  return section.map((line) => /^url\s*=\s*(.+)$/.exec(line)?.[1]).find((url) => url !== undefined);
}

/** Whether two URLs are for the same repository, even if one uses SSH and the other HTTPS. */
export const isSameRemote = (a: string, b: string) => remoteKey(a) === remoteKey(b);

function remoteKey(url: string): string {
  let host: string;
  let path: string;
  if (URL.canParse(url) && url.includes('://')) {
    ({ hostname: host, pathname: path } = new URL(url));
  } else {
    // The short form of SSH URLs: git@github.com:owner/name
    const [, short, rest] = /^(?:[^@/]+@)?([^:/]+):(.*)$/.exec(url) ?? [];
    host = short ?? '';
    path = rest ?? url;
  }
  const name = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/, '');
  return `${host}/${name}`.toLowerCase();
}
