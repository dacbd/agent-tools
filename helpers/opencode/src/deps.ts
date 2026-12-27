import type { OpencodeClient } from '@opencode-ai/sdk/v2/client';

/** Everything the helpers use from outside. They read no environment variables and keep no state. */
export interface OpencodeDeps {
  /** An initialized client, from `createOpencodeClient` in `@opencode-ai/sdk/v2/client`. */
  client: OpencodeClient;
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
