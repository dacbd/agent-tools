# @agent-tools/opencode

Lets an agent put other coding agents to work: start sessions in the projects on an [opencode](https://opencode.ai) 2 server, follow them, answer their questions and look at what they changed. Every tool makes specific calls with the official client; there is no shell, and nothing has to be installed next to the agent.

```ts
import { setupOpencodeTools } from '@agent-tools/opencode';
import { OpenCode } from '@opencode/client';
import { ToolLoopAgent } from 'ai';

const credentials = Buffer.from(`opencode:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64');
const client = OpenCode.make({
  baseUrl: 'https://opencode.example.com',
  headers: { Authorization: `Basic ${credentials}` },
});

const agent = new ToolLoopAgent({
  model: 'anthropic/claude-opus-5.6',
  tools: setupOpencodeTools({ client, mode: 'create' }),
  // Optional: have a person confirm some of the calls.
  toolApproval: { opencode_session_start: 'user-approval' },
});

const { text } = await agent.generate({
  prompt: 'Upgrade zod to version 4 in the web and api projects, and tell me what changed.',
});
```

Run the server with `OPENCODE_SERVER_PASSWORD=… opencode serve --hostname 0.0.0.0`. One server is enough for all projects on a machine. For several machines, call `setupOpencodeTools` for each and give the tools of each its own prefix.

This needs version 2 of opencode and its client, `@opencode/client`. The client of `@opencode-ai/sdk` is for the API of version 1; it is refused.

## Configuration

| Option     | Default       |                                               |
| ---------- | ------------- | --------------------------------------------- |
| `client`   | required      | An `OpenCodeClient` with the server's address |
| `mode`     | `'read_only'` | How much the agent may do                     |
| `advanced` | `false`       | Offer more than the everyday tools            |

Each mode includes the ones above it. Tools outside the mode are not given to the agent at all.

| Mode          | Allows                                      | Simple                                                                                       | Added by `advanced`                                     |
| ------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `read_only`   | Looking and waiting                         | `project_list` `session_list` `session_get` `session_wait` `session_messages` `session_diff` | `project_diff` `agent_list` `model_list` `command_list` |
| `operate`     | Stopping coding agents                      | `session_abort`                                                                              |                                                         |
| `create`      | Giving coding agents work                   | `session_start` `session_prompt` `question_answer` `permission_reject`                       |                                                         |
| `destructive` | Deleting, undoing, and granting permissions | `session_delete` `permission_approve`                                                        | `session_revert` `session_unrevert` `worktree_remove`   |

Tool names start with `opencode_`, as in `opencode_session_start`.

## How sessions work

`opencode_session_start` returns as soon as the coding agent is working, so that an agent can start several, in one project or in many. `opencode_session_wait` then returns their replies once they are done. Every session has a state:

| State         | Meaning                                                                   |
| ------------- | ------------------------------------------------------------------------- |
| `working`     | Busy, waiting for a subagent, or retrying after a provider error          |
| `needs_input` | Waiting for a permission or an answer, and doing nothing until it gets it |
| `finished`    | Done, with the result in `lastReply`                                      |
| `failed`      | Ended by an error                                                         |
| `stopped`     | Aborted or interrupted                                                    |
| `new`         | Not prompted yet                                                          |

Sessions in the same project share its files. Pass `worktree` to have a session work in a Git worktree with a branch of its own.

Subagents have sessions of their own and work in the background. A session is `working` until all of them are done, and aborting it stops them too. What a subagent asks for is listed with the ID of its own session, which is where the answer goes.

## Results

Tools return `{ ok: true, data }`, or `{ ok: false, error: { code, reason, message, hint } }` when something goes wrong, so the agent can read the error and react. They only throw when the agent run is aborted. A session that failed is still `ok: true`, with `state: 'failed'`.

opencode accepts prompts for directories, agents and models that do not exist, and then does nothing. The tools check these first and say what is available instead.

## Security

- **The mode limits this agent, not the coding agents it starts.** From `create` on, an agent can have anything done that opencode allows its coding agents, and by default that is nearly everything the server's user can do: change and delete files, run commands, and use whatever credentials are there. Restrict this with [permissions](https://opencode.ai/docs/permissions) in the configuration of opencode, and run the server as a user or in a container that only has what the projects need.
- **An agent can use every directory the server can reach**, not only the listed projects, and read and continue every session on it, including those of other people. opencode has no access control beyond its password. Use separate servers to keep projects apart.
- **Set a password.** Without one, everyone who can reach the server can run commands on it. It is sent with every request, so use HTTPS or a private network.
- **Approving permissions takes `destructive` mode,** because opencode asks for what its owner wanted a person to check. Approvals are for a single request; approving something for good is not offered, since that would apply to all sessions in the project. In `create` mode an agent can only refuse, and tell the coding agent what to do instead.
- **Left out on purpose:** running shell commands directly, terminals, sharing sessions publicly, and changing the server's configuration, providers or credentials. API keys of model providers are never shown, but anything a coding agent read or wrote can appear in its messages and diffs.

## Tests

`just test opencode` runs the unit tests. `just test-integration opencode` runs the tools against a real opencode 2.6 server, which is downloaded to `.cache` on first use (Linux and macOS). It has its own home directory and a scripted stand-in for the model, so no account is used and no tokens are spent.
