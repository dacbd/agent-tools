# @agent-tools/opencode-helpers

Functions that take care of the longer processes on an [opencode](https://opencode.ai) 2 server, for your own code to call. To let an agent work with the server itself, see [`@agent-tools/opencode`](../../tool/opencode).

```ts
import { createCodeSession, removeWorktree, runGit, runPrompt } from '@agent-tools/opencode-helpers';
import { OpenCode } from '@opencode/client';

const deps = { client: OpenCode.make({ baseUrl: 'https://opencode.example.com', headers }) };

const session = await createCodeSession(deps, {
  repo: 'dacbd/toolboxes',
  worktree: 'upgrade-zod', // optional
  ref: 'HEAD', // the newest commit of the default branch
});
const { sessionID, directory, branch } = session;
const reply = await runPrompt(deps, { sessionID, prompt: 'Upgrade zod to version 4 and commit it' });
await runGit(deps, { directory, args: ['push', 'origin', branch] });
await removeWorktree(deps, session);
```

Install it from this repository, at a commit you have picked:

```sh
pnpm add '@opencode/client' 'github:dacbd/agent-tools#<commit>&path:/helpers/opencode'
```

It is built during the installation. pnpm asks you to allow that, and names the entry to add to `allowBuilds` in `pnpm-workspace.yaml`.

| Function            | What it does                                                                                    |
| ------------------- | ----------------------------------------------------------------------------------------------- |
| `ensureProject`     | Returns the project of a repository, and clones the repository first if the server lacks it     |
| `createCodeSession` | The same, and then creates a session in it, or in a new worktree, ready for its first prompt    |
| `runPrompt`         | Gives a session a prompt, waits until it and its subagents are done, and returns the last reply |
| `stopSession`       | Stops a session and its subagents                                                               |
| `removeWorktree`    | Removes the worktree and branch of a session, with everything that was not pushed               |
| `fetchCommit`       | Fetches a branch, tag, commit or pull request from the remote, and returns the SHA              |
| `runGit`            | Runs Git in a directory on the server, and returns what it printed                              |
| `runCommand`        | Runs any program on the server, and returns its exit code and output                            |

## Dependencies

The first argument has everything a helper uses from outside; the second has what this call is about. Helpers read no environment variables and keep nothing between calls.

| Dependency            | Default                          |                                                                       |
| --------------------- | -------------------------------- | --------------------------------------------------------------------- |
| `client`              | required                         | An `OpenCodeClient` from `@opencode/client`                           |
| `remoteUrl`           | GitHub over HTTPS                | Where to clone from, e.g. ``(repo) => `git@github.com:${repo}.git` `` |
| `root`                | `projects` in the home directory | Absolute path on the server to clone to, each in `<owner>/<name>`     |
| `cloneTimeoutSeconds` | `600`                            | How long cloning may take                                             |

The second argument also takes a `signal` to abort with. If the server is away for up to a minute, such as during a restart, requests that are safe to repeat are repeated.

## How a repository is found

1. If it is in `<root>/<owner>/<name>`, that is used.
2. Otherwise, a project that was opened on the server before is used if its directory has the name of the repository and its remote `origin` is the same, whether over SSH or HTTPS.
3. Otherwise, it is cloned. If several callers do that at the same time, all of them end up with the same clone.

An existing clone is used as it is. It is not updated, and may have another branch checked out or uncommitted changes. A worktree keeps a session away from those changes. It starts at the last commit of the clone, or at the newest one of the remote if you pass a `ref`.

opencode remembers what a directory was when it was first opened. If that was before the repository was cloned to it, worktrees do not work there until the server has reloaded.

## Jobs that nobody watches

`runPrompt` is for these. It refuses the permissions that the coding agent asks for and dismisses its questions, telling it to go on without them. If the session fails, is stopped by someone else, or the `signal` aborts, it throws, and stops whatever is still running.

## Code that is not trusted

opencode runs the plugins and MCP servers that a repository configures as soon as it opens it, and by default lets coding agents run commands. To have somebody else's code looked at, such as a pull request, pass `readOnly: true`:

```ts
const session = await createCodeSession(deps, {
  repo: 'dacbd/toolboxes',
  worktree: 'review-7',
  ref: 'pull/7/head',
  readOnly: true,
});
```

- The session and its subagents can only read and search files in the worktree. Commands, changes, the network, and files elsewhere on the server are refused.
- The session works one directory above the files, so that opencode does not load what the repository configures.
- Symbolic links are replaced by files that say where they led, because opencode follows them out of the worktree.

The code can still contain text that tries to talk the model into something, so do not act on the reply as if it came from someone you trust.

## Private repositories

The server clones with the Git credentials of the user it runs as, such as an SSH key or a credential helper. Without them cloning fails right away instead of waiting for a password. Do not put a token in `remoteUrl`: Git saves the URL in the clone, where coding agents can read it.

## Errors

Helpers throw an `OpencodeError`, with `details` of `{ reason, message, hint }`:

| Reason           | Meaning                                                                             |
| ---------------- | ----------------------------------------------------------------------------------- |
| `Conflict`       | Something else is in the directory. It is never overwritten                         |
| `Incomplete`     | The clone was interrupted or failed halfway, or the repository has no commits yet   |
| `CloneFailed`    | Git could not clone the repository. The message has what it printed                 |
| `GitFailed`      | Another Git command failed. The message has what it printed                         |
| `Timeout`        | Cloning or a command took too long. It was stopped, and an unfinished clone deleted |
| `SessionFailed`  | The session ended with an error, such as one of the model provider                  |
| `SessionStopped` | The session was aborted or interrupted before it was done                           |
| `Unavailable`    | The server did not answer                                                           |

Other reasons come from the server itself.

## Tests

`just test opencode-helpers` runs the unit tests. `just test-integration opencode-helpers` clones local repositories with a real opencode server, the same one that the tests of [`@agent-tools/opencode`](../../tool/opencode#tests) use.
