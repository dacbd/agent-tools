# @agent-tools/opencode-helpers

Functions that take care of the longer processes on an [opencode](https://opencode.ai) server, for your own code to call. To let an agent work with the server itself, see [`@agent-tools/opencode`](../../tool/opencode).

```ts
import { createCodeSession } from '@agent-tools/opencode-helpers';
import { createOpencodeClient } from '@opencode-ai/sdk/v2/client';

const deps = { client: createOpencodeClient({ baseUrl: 'https://opencode.example.com', headers }) };

const { sessionID, directory, branch } = await createCodeSession(deps, {
  repo: 'dacbd/toolboxes',
  worktree: 'upgrade-zod', // optional
});
await deps.client.session.promptAsync({
  sessionID,
  parts: [{ type: 'text', text: 'Upgrade zod to version 4' }],
});
```

| Function            | What it does                                                                                 |
| ------------------- | -------------------------------------------------------------------------------------------- |
| `ensureProject`     | Returns the project of a repository, and clones the repository first if the server lacks it  |
| `createCodeSession` | The same, and then creates a session in it, or in a new worktree, ready for its first prompt |

## Dependencies

The first argument has everything a helper uses from outside; the second has what this call is about. Helpers read no environment variables and keep nothing between calls.

| Dependency            | Default                          |                                                                       |
| --------------------- | -------------------------------- | --------------------------------------------------------------------- |
| `client`              | required                         | An `OpencodeClient` from `@opencode-ai/sdk/v2/client`                 |
| `remoteUrl`           | GitHub over HTTPS                | Where to clone from, e.g. ``(repo) => `git@github.com:${repo}.git` `` |
| `root`                | `projects` in the home directory | Absolute path on the server to clone to, each in `<owner>/<name>`     |
| `cloneTimeoutSeconds` | `600`                            | How long cloning may take                                             |

The second argument also takes a `signal` to abort with.

## How a repository is found

1. If it is in `<root>/<owner>/<name>`, that is used.
2. Otherwise, a project that was opened on the server before is used if its directory has the name of the repository and its remote `origin` is the same, whether over SSH or HTTPS.
3. Otherwise, it is cloned. If several callers ask for it at the same time, one clones it and the others wait.

An existing clone is used as it is. It is not updated, and may have another branch checked out or uncommitted changes. A worktree keeps a session away from those changes, but starts at the last commit of the clone, not of the remote.

## Private repositories

The server clones with the Git credentials of the user it runs as, such as an SSH key or a credential helper. Without them cloning fails right away instead of waiting for a password. Do not put a token in `remoteUrl`: Git saves the URL in the clone, where coding agents can read it.

## Errors

Helpers throw an `OpencodeError`, with `details` of `{ reason, message, hint }`:

| Reason        | Meaning                                                                           |
| ------------- | --------------------------------------------------------------------------------- |
| `Conflict`    | Something else is in the directory. It is never overwritten                       |
| `Incomplete`  | The clone was interrupted or failed halfway, or the repository has no commits yet |
| `CloneFailed` | Git failed. opencode does not pass on what it printed                             |
| `Timeout`     | Cloning took too long. It was stopped and what it had cloned was deleted          |

Other reasons come from the server itself.

## Tests

`just test opencode-helpers` runs the unit tests. `just test-integration opencode-helpers` clones local repositories with a real opencode server, the same one that the tests of [`@agent-tools/opencode`](../../tool/opencode#tests) use.
