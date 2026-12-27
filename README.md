# agent-tools

Reusable tools for agents built with the [Vercel AI SDK](https://ai-sdk.dev). Each tool lives in its own package under `tool/<name>` and exports a setup function: pass it a connection, and it returns a set of tools to hand to an agent.

| Tool                      | Setup function       | What it does                                                         |
| ------------------------- | -------------------- | -------------------------------------------------------------------- |
| [argocd](tool/argocd)     | `setupArgocdTools`   | Deploy and inspect applications through the API of Argo CD           |
| [kubectl](tool/kubectl)   | `setupKubectlTools`  | Work with a Kubernetes cluster through its API, without a shell      |
| [opencode](tool/opencode) | `setupOpencodeTools` | Start and follow coding agents in the projects on an opencode server |

All of them take the same options: `mode` decides how much an agent may change (`read_only`, `operate`, `create` or `destructive`), and `advanced` offers more than the everyday tools.

## Helpers

Packages under `helpers/<name>` are for your own code rather than for agents: functions that take care of processes with many steps. They get everything they use from outside, such as an initialized client, as their first argument.

| Helpers                      | What they do                                                                                                   |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------- |
| [opencode](helpers/opencode) | Run coding agents on a repository in worktrees of their own, whether the opencode server already has it or not |

## Development

You need Node.js 22 or newer, [pnpm](https://pnpm.io) and [just](https://just.systems).

```sh
just install
just check          # lint, types, unit and integration tests
just test kubectl   # most recipes take the name of one tool
just                # list all recipes
```

## Adding a tool

1. Create `tool/<name>` with a package named `@agent-tools/<name>` and the scripts `build`, `typecheck`, `test` and, if it needs a real service, `test:integration`. The recipes in the `justfile` pick it up from there.
2. Export `setup<Name>Tools(config)`. It takes a client the caller has already initialized or, for services without an official one, an address and credentials. The package should never read credentials or environment variables itself.
3. Define the tools with `toolDefiner` and `buildTools` from [`@agent-tools/core`](lib/core). That takes care of the modes, `advanced`, cancellation, and returning JSON for errors too: `{ ok: true, data }` or `{ ok: false, error }`.
4. Give each tool the lowest mode that covers the worst it can do. If that depends on an option, make it two tools.
5. Prefix tool names with `<name>_`, so that sets from several packages can be combined.
6. Test against the real service where possible. [`@agent-tools/test-cluster`](lib/test-cluster) starts a Kubernetes API server and whatever runs on top of it, without inheriting the environment, so that tests cannot reach a cluster you are logged in to.

The AI SDK changes quickly. Its official skill is installed in `.agents/skills/ai-sdk` (and linked for Claude Code), and tells coding agents to work from the documentation bundled with the installed version. `just update-skills` updates it.
