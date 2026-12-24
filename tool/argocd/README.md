# @agent-tools/argocd

Gives an agent the abilities of the `argocd` CLI as individual tools. Every tool makes specific calls to the Argo CD API; there is no shell, and no `argocd` binary is needed.

```ts
import { setupArgocdTools } from '@agent-tools/argocd';
import { ToolLoopAgent } from 'ai';

const agent = new ToolLoopAgent({
  model: 'anthropic/claude-opus-5.6',
  tools: setupArgocdTools({
    url: 'https://argocd.example.com',
    token: process.env.ARGOCD_TOKEN ?? '',
    mode: 'operate',
  }),
  // Optional: have a person confirm some of the calls.
  toolApproval: { argocd_app_sync: 'user-approval' },
});

const { text } = await agent.generate({ prompt: 'Why is the checkout application out of sync?' });
```

Get a token with `argocd account generate-token` or `argocd proj role create-token`.

## Configuration

| Option     | Default       |                                                                                                      |
| ---------- | ------------- | ---------------------------------------------------------------------------------------------------- |
| `url`      | required      | Address of the Argo CD server, including the path if it is served from one                           |
| `token`    | required      | API token of an Argo CD account or project role                                                      |
| `mode`     | `'read_only'` | How much the agent may change                                                                        |
| `advanced` | `false`       | Offer nearly all of the CLI instead of the everyday commands                                         |
| `fetch`    | global        | Used for every request. Pass your own to trust a private CA, go through a proxy or add other headers |

Each mode includes the ones above it. Tools outside the mode are not given to the agent at all.

| Mode          | Allows                               | Simple                                                                                           | Added by `advanced`                                                                                                                                                                                                  |
| ------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `read_only`   | Looking                              | `app_list` `app_get` `app_resources` `app_diff` `app_history` `app_logs` `app_events` `app_wait` | `app_get_resource` `app_manifests` `app_revision` `app_actions` `app_sync_windows` `appset_list` `appset_get` `proj_list` `proj_get` `repo_list` `repo_refs` `repo_charts` `cluster_list` `can_i` `whoami` `version` |
| `operate`     | Deploying what is already configured | `app_sync` `app_rollback` `app_restart`                                                          | `app_refresh` `app_terminate` `app_run_action`                                                                                                                                                                       |
| `create`      | Adding and changing configuration    | `app_create` `app_set`                                                                           | `app_patch` `app_patch_resource` `appset_create` `appset_generate` `proj_create` `proj_update` `repo_add`                                                                                                            |
| `destructive` | Deleting, pruning and forcing        | `app_delete` `app_prune`                                                                         | `app_sync_force` `app_delete_resource` `appset_delete` `proj_delete` `repo_delete`                                                                                                                                   |

Tool names start with `argocd_`, as in `argocd_app_sync`.

## Results

Tools return `{ ok: true, data }`, or `{ ok: false, error: { code, reason, message, hint } }` when something goes wrong, so the agent can read the error and react. They only throw when the agent run is aborted.

Syncing and rolling back wait for the operation to finish, for 60 seconds by default, and return its result for every resource. A sync that fails is still `ok: true`, with `succeeded: false`.

## Security

- **The mode is not a replacement for RBAC.** It decides which tools exist; the token decides what they can reach. Use an account or project role that is limited to what the agent needs.
- **In `operate` mode, an agent can deploy any revision** in the repository of an application, unless automated syncing is on. Set `application.sync.requireOverridePrivilegeForRevisionSync` in Argo CD to require a separate permission for that. `argocd_app_run_action` runs the actions defined in Argo CD, including your own. Most change a resource; a few, such as `create-job`, create one. The built-in `delete` and `allow-data-loss` are refused.
- **In `create` mode, a change can still lead to deletions** where automated syncing with pruning is on, because Argo CD then removes whatever is no longer in the source. An agent in this mode can also turn that on, and changing an ApplicationSet deletes applications it no longer generates.
- **Secret values are never shown:** Argo CD hides them in manifests and diffs. This covers Secret objects only. Passwords in Helm parameters or values, a ConfigMap or a log are visible.
- **Left out on purpose:** everything that manages access, such as accounts, tokens, repository credentials, certificates, GPG keys and registering clusters. Syncing local manifests, which bypasses Git, and opening a terminal in a pod are left out too.

## Tests

`just test argocd` runs the unit tests. `just test-integration argocd` runs the tools against a real Argo CD 3.6 with a real Kubernetes API server, which are downloaded to `.cache` on first use (Linux and macOS). No pods run there, so logs are only tested against a stub.
