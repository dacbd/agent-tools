# @agent-tools/kubectl

Gives an agent the abilities of `kubectl` as individual tools. Every tool makes specific calls to the Kubernetes API; there is no shell, and no `kubectl` binary is needed.

```ts
import { setupKubectlTools } from '@agent-tools/kubectl';
import { KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { ToolLoopAgent } from 'ai';

const kubeConfig = new KubeConfig();
kubeConfig.loadFromDefault();

const agent = new ToolLoopAgent({
  model: 'anthropic/claude-opus-5.6',
  tools: setupKubectlTools({
    client: KubernetesObjectApi.makeApiClient(kubeConfig),
    mode: 'operate',
  }),
  // Optional: have a person confirm some of the calls.
  toolApproval: { kubectl_scale: 'user-approval' },
});

const { text } = await agent.generate({ prompt: 'Why is the checkout deployment unhealthy?' });
```

## Configuration

| Option     | Default       |                                                                                                    |
| ---------- | ------------- | -------------------------------------------------------------------------------------------------- |
| `client`   | required      | A `KubernetesObjectApi`. Its credentials, middleware and default namespace are used for every call |
| `mode`     | `'read_only'` | How much the agent may change                                                                      |
| `advanced` | `false`       | Offer nearly all of kubectl instead of the everyday commands                                       |

Each mode includes the ones above it. Tools outside the mode are not given to the agent at all.

| Mode          | Allows                               | Simple                                                  | Added by `advanced`                                                                                                                 |
| ------------- | ------------------------------------ | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `read_only`   | Looking                              | `get` `describe` `logs` `events` `top` `rollout_status` | `rollout_history` `wait` `explain` `api_resources` `version` `auth_can_i` `auth_whoami`                                             |
| `operate`     | Operating what already exists        | `rollout_restart` `rollout_undo` `scale`                | `rollout_pause` `rollout_resume` `cordon` `uncordon`                                                                                |
| `create`      | Adding and updating resources        | `create` `apply` `set_image`                            | `diff` `patch` `replace` `set_env` `set_resources` `label` `annotate` `taint` `run` `expose` `autoscale` `create_job` `certificate` |
| `destructive` | Deleting resources and evicting pods | `delete`                                                | `delete_collection` `drain`                                                                                                         |

Tool names start with `kubectl_`, as in `kubectl_get`.

## Results

Tools return `{ ok: true, data }`, or `{ ok: false, error: { code, reason, message, hint } }` when something goes wrong, so the agent can read the error and react. They only throw when the agent run is aborted.

Lists are summarized into the columns `kubectl get` prints, unless the agent asks for full objects. Tools that change something accept `dryRun`.

## Security

- **The mode is not a replacement for RBAC.** It decides which tools exist; the credentials in `client` decide what they can reach. Use a service account that is limited to what the agent needs. In `create` mode in particular, an agent can create anything its credentials allow, including pods that run arbitrary commands and new role bindings.
- **Secret values are never shown.** Agents see the keys and the size of each value. This covers Secret objects only: passwords in a ConfigMap, a pod's environment or a log are visible.
- **Left out on purpose:** `exec`, `attach`, `cp`, `debug`, `port-forward` and `proxy`, because they would give the agent a shell or a network connection into the cluster. Commands that only concern the local machine, such as `config`, `kustomize` and `edit`, are left out too.

## Tests

`just test kubectl` runs the unit tests. `just test-integration kubectl` runs the tools against a real API server and etcd, which are downloaded to `.cache` on first use (Linux and macOS).
