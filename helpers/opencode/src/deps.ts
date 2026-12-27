import { OpencodeApi } from '@agent-tools/opencode/api';
import type { OpenCodeClient } from '@opencode/client';

/** Everything the helpers use from outside. They read no environment variables and keep no state. */
export interface OpencodeDeps {
  /** An initialized client, from `OpenCode.make` in `@opencode/client`. */
  client: OpenCodeClient;
  /**
   * Where the server clones a repository from. Defaults to GitHub over HTTPS. Leave credentials
   * out: Git saves the URL in the clone, where coding agents can read it.
   */
  remoteUrl?: (repo: string) => string;
  /**
   * Absolute path on the server that repositories are cloned to, each in `<owner>/<name>`.
   * Defaults to `projects` in the home directory of the server's user.
   */
  root?: string;
  /** How long cloning may take. Defaults to 10 minutes. */
  cloneTimeoutSeconds?: number;
}

/** How long to wait for the server to come back, so that a restart does not end a long job. */
const PATIENCE_MS = 60_000;

export const connect = ({ client }: OpencodeDeps, signal?: AbortSignal) =>
  new OpencodeApi(client, signal, PATIENCE_MS);
