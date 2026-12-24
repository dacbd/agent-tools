import { badRequest, pollUntil, ToolError, toErrorDetails } from '@agent-tools/core';
import {
  defineTool,
  fieldSelector,
  labelSelector,
  namespace,
  objectName,
  resourceType,
  ToolMode,
  z,
} from '../define.js';
import { findEvents } from '../events.js';
import { explainField } from '../explain.js';
import { presentObject, presentTable } from '../present.js';
import { parseQuantity, toMebibytes, toMillicores } from '../quantity.js';
import type { ApiResource, KubeList, KubeObject } from '../types.js';

const TABLE = 'application/json;as=Table;v=v1;g=meta.k8s.io,application/json';
const MAX_LOG_CHARACTERS = 50_000;

const mode = ToolMode.ReadOnly;

export const get = defineTool({
  mode,
  description:
    'Get one object by name, or list objects of a type. Lists default to a summary with the columns `kubectl get` prints; use output "full" for complete objects. Secret values are always redacted.',
  input: z.object({
    resource: resourceType,
    name: objectName.optional().describe('Name of a single object. Omit to list'),
    namespace,
    allNamespaces: z.boolean().optional().describe('List across all namespaces'),
    labelSelector,
    fieldSelector,
    output: z
      .enum(['summary', 'wide', 'full'])
      .optional()
      .describe('Defaults to "full" with a name and "summary" without'),
    limit: z
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Maximum objects to list. Defaults to 100, or 10 with output "full"'),
    continue: z.string().optional().describe('Token from a previous list, to get its next page'),
  }),
  async run(input, { client }) {
    const resource = await client.resolve(input.resource);
    const output = input.output ?? (input.name ? 'full' : 'summary');
    const accept = output === 'full' ? undefined : TABLE;

    if (input.name !== undefined) {
      if (input.allNamespaces) throw badRequest('allNamespaces cannot be combined with name');
      const object = await client.json('GET', client.path(resource, input), { accept });
      if (output === 'full') return presentObject(object, resource);
      return presentTable(object, output === 'wide')[0];
    }

    const list = await client.json<KubeObject & KubeList>('GET', client.path(resource, input), {
      accept,
      query: {
        labelSelector: input.labelSelector,
        fieldSelector: input.fieldSelector,
        limit: input.limit ?? (output === 'full' ? 10 : 100),
        continue: input.continue,
      },
    });
    const items =
      output === 'full'
        ? (list.items ?? []).map((item) => presentObject(item, resource))
        : presentTable(list, output === 'wide');
    return {
      resource: resource.plural,
      count: items.length,
      items,
      ...(list.metadata?.continue && {
        continue: list.metadata.continue,
        remaining: list.metadata.remainingItemCount,
      }),
    };
  },
});

export const describe = defineTool({
  mode,
  description:
    'Show one object in full together with its recent events. Use this to find out why something is unhealthy.',
  input: z.object({ resource: resourceType, name: objectName, namespace }),
  async run(input, { client, signal }) {
    const resource = await client.resolve(input.resource);
    const object = await client.get(resource, input.name, input.namespace);
    // Being unable to read events should not hide the object itself.
    const events = await findEvents(client, {
      kind: resource.kind,
      name: input.name,
      namespace: object.metadata?.namespace,
      allNamespaces: !resource.namespaced,
      limit: 25,
    }).catch((error) => {
      signal?.throwIfAborted();
      return { events: [], eventsError: toErrorDetails(error) };
    });
    return { object: presentObject(object, resource), ...events };
  },
});

export const logs = defineTool({
  mode,
  description: 'Read the most recent log lines of a container in a pod.',
  input: z.object({
    pod: z.string().min(1).describe('Pod name'),
    namespace,
    container: z.string().min(1).optional().describe('Required when the pod has more than one container'),
    tailLines: z
      .int()
      .min(1)
      .max(5_000)
      .optional()
      .describe('Lines from the end of the log. Defaults to 100'),
    sinceSeconds: z.int().min(1).optional().describe('Only lines newer than this many seconds'),
    previous: z
      .boolean()
      .optional()
      .describe('Read the previous, terminated instance. Use this for crash-looping containers'),
    timestamps: z.boolean().optional().describe('Prefix each line with its timestamp'),
  }),
  async run(input, { client }) {
    const pods = await client.resolveKind('v1', 'Pod');
    const path = client.path(pods, {
      name: input.pod,
      namespace: input.namespace,
      subresource: 'log',
    });
    const { text } = await client.request('GET', path, {
      accept: '*/*',
      query: {
        container: input.container,
        tailLines: input.tailLines ?? 100,
        sinceSeconds: input.sinceSeconds,
        previous: input.previous,
        timestamps: input.timestamps,
      },
    });
    const truncated = text.length > MAX_LOG_CHARACTERS;
    return {
      pod: input.pod,
      namespace: input.namespace ?? client.defaultNamespace,
      ...(input.container && { container: input.container }),
      // The end of a log is the part worth keeping.
      logs: truncated ? text.slice(-MAX_LOG_CHARACTERS) : text,
      ...(truncated && { truncated: `Only the last ${MAX_LOG_CHARACTERS} characters are shown` }),
    };
  },
});

export const events = defineTool({
  mode,
  description: 'List recent events, oldest first, optionally for one object or only warnings.',
  input: z.object({
    namespace,
    allNamespaces: z.boolean().optional().describe('Include events from all namespaces'),
    resource: resourceType.optional().describe('Only events about this resource type'),
    name: objectName.optional().describe('Only events about the object with this name'),
    type: z.enum(['Normal', 'Warning']).optional(),
    limit: z.int().min(1).max(200).optional().describe('Number of most recent events. Defaults to 50'),
  }),
  async run({ resource, ...query }, { client }) {
    const kind = resource && (await client.resolve(resource)).kind;
    return findEvents(client, { ...query, kind, limit: query.limit ?? 50 });
  },
});

export const top = defineTool({
  mode,
  description:
    'Show current CPU (millicores) and memory (MiB) usage of pods or nodes, highest CPU first. Needs metrics-server in the cluster.',
  input: z.object({
    resource: z.enum(['pods', 'nodes']),
    name: objectName.optional().describe('Only this pod or node'),
    namespace,
    allNamespaces: z.boolean().optional().describe('Show pods from all namespaces'),
    labelSelector,
  }),
  async run(input, { client }) {
    const isPods = input.resource === 'pods';
    const kind = isPods ? 'PodMetrics' : 'NodeMetrics';
    const metrics = await client.resolveKind('metrics.k8s.io/v1beta1', kind).catch((error) => {
      const { code } = toErrorDetails(error);
      if (code !== 404 && code !== 503) throw error;
      throw new ToolError({
        code,
        reason: 'MetricsUnavailable',
        message: 'The metrics API is not available. metrics-server may not be installed',
      });
    });
    const { items } = input.name
      ? { items: [await client.get(metrics, input.name, input.namespace)] }
      : await client.listAll(metrics, { ...input, max: 5_000 });

    const byCpu = <T extends { cpuMillicores: number }>(usage: T[]) =>
      usage.sort((a, b) => b.cpuMillicores - a.cpuMillicores);

    if (isPods) {
      return {
        pods: byCpu(
          items.map(({ metadata, containers = [] }) => {
            const usage = (containers as { name: string; usage: Usage }[]).map((container) => ({
              name: container.name,
              ...presentUsage(container.usage),
            }));
            return {
              namespace: metadata?.namespace,
              name: metadata?.name,
              cpuMillicores: usage.reduce((sum, { cpuMillicores }) => sum + cpuMillicores, 0),
              memoryMiB: usage.reduce((sum, { memoryMiB }) => sum + memoryMiB, 0),
              ...(usage.length > 1 && { containers: usage }),
            };
          }),
        ),
      };
    }

    const nodes = await client.listAll(await client.resolveKind('v1', 'Node'), { max: 5_000 });
    const allocatable = new Map(nodes.items.map((node) => [node.metadata?.name, node.status?.allocatable]));
    return {
      nodes: byCpu(
        items.map(({ metadata, usage }) => {
          const capacity = allocatable.get(metadata?.name);
          return {
            name: metadata?.name,
            ...presentUsage(usage),
            cpuPercent: percent(usage.cpu, capacity?.cpu),
            memoryPercent: percent(usage.memory, capacity?.memory),
          };
        }),
      ),
    };
  },
});

interface Usage {
  cpu: string;
  memory: string;
}

function presentUsage(usage: Usage) {
  return { cpuMillicores: toMillicores(usage.cpu), memoryMiB: toMebibytes(usage.memory) };
}

function percent(used: string, total: string | undefined): number | undefined {
  return total ? Math.round((parseQuantity(used) / parseQuantity(total)) * 100) : undefined;
}

export const wait = defineTool({
  mode,
  advanced: true,
  description:
    'Wait until an object has a status condition, exists, or is gone. Returns met: false if that does not happen in time.',
  input: z.object({
    resource: resourceType,
    name: objectName,
    namespace,
    for: z.enum(['condition', 'create', 'delete']),
    condition: z
      .string()
      .min(1)
      .optional()
      .describe('Condition type when waiting for a condition, e.g. "Ready", "Available", "Complete"'),
    conditionStatus: z.enum(['True', 'False', 'Unknown']).optional().describe('Defaults to "True"'),
    timeoutSeconds: z.int().min(0).max(600).optional().describe('Defaults to 60'),
  }),
  async run(input, { client, signal }) {
    if (input.for === 'condition' && !input.condition) {
      throw badRequest('condition is required when waiting for a condition');
    }
    const resource = await client.resolve(input.resource);
    let uid: string | undefined;
    const { done, ...result } = await pollUntil(input.timeoutSeconds ?? 60, signal, async () => {
      if (input.for !== 'condition') {
        const object = await client.getOrUndefined(resource, input.name, input.namespace);
        uid ??= object?.metadata?.uid;
        // An object recreated under the same name is not the one we waited for.
        const gone = !object || object.metadata?.uid !== uid;
        return { done: input.for === 'delete' ? gone : !!object };
      }
      const object = await client.get(resource, input.name, input.namespace);
      const conditions: Condition[] = object.status?.conditions ?? [];
      const condition = conditions.find(({ type }) => type.toLowerCase() === input.condition?.toLowerCase());
      const met = condition?.status === (input.conditionStatus ?? 'True');
      return { done: met, conditions };
    });
    return { met: done, ...result };
  },
});

interface Condition {
  type: string;
  status: string;
}

export const explain = defineTool({
  mode,
  advanced: true,
  description:
    "Document a resource type or one of its fields, from the cluster's own schema. Use this to check field names before writing a manifest.",
  input: z.object({
    resource: resourceType,
    field: z
      .string()
      .min(1)
      .optional()
      .describe('Dotted path below the resource, e.g. "spec.template.spec.containers"'),
  }),
  async run({ resource, field }, { client }) {
    return explainField(client, await client.resolve(resource), field);
  },
});

export const apiResources = defineTool({
  mode,
  advanced: true,
  description: 'List the resource types this cluster supports, including custom resources.',
  input: z.object({
    group: z.string().optional().describe('Only this API group, e.g. "apps". Use "" for core'),
    namespaced: z.boolean().optional().describe('Only namespaced (true) or cluster-scoped (false) types'),
    search: z.string().min(1).optional().describe('Only types whose name, kind or group contains this text'),
  }),
  async run({ group, namespaced, search }, { client }) {
    const text = search?.toLowerCase();
    const matches = (resource: ApiResource) =>
      (group === undefined || resource.group === group) &&
      (namespaced === undefined || resource.namespaced === namespaced) &&
      (!text ||
        [resource.plural, resource.kind, resource.group].some((value) => value.toLowerCase().includes(text)));
    const resources = (await client.allResources()).filter(matches);
    return {
      count: resources.length,
      resources: resources.map(({ plural, shortNames, groupVersion, kind, namespaced, verbs }) => ({
        name: plural,
        ...(shortNames.length > 0 && { shortNames }),
        apiVersion: groupVersion,
        kind,
        namespaced,
        verbs,
      })),
    };
  },
});

export const version = defineTool({
  mode,
  advanced: true,
  description: 'Show the Kubernetes version of the cluster.',
  input: z.object({}),
  run: (_, { client }) => client.json('GET', '/version'),
});

export const authCanI = defineTool({
  mode,
  advanced: true,
  description: "Check whether the cluster's access rules permit these credentials to do something.",
  input: z.object({
    verb: z.string().min(1).describe('e.g. "get", "list", "create", "patch", "delete", or "*"'),
    resource: resourceType,
    subresource: z.string().min(1).optional().describe('e.g. "log", "scale"'),
    name: objectName.optional().describe('Limit the check to the object with this name'),
    namespace,
    allNamespaces: z.boolean().optional().describe('Check for access in every namespace'),
  }),
  async run(input, { client }) {
    const resource = await client.resolve(input.resource);
    const inNamespace = resource.namespaced && !input.allNamespaces;
    const review = await client.json('POST', '/apis/authorization.k8s.io/v1/selfsubjectaccessreviews', {
      body: {
        apiVersion: 'authorization.k8s.io/v1',
        kind: 'SelfSubjectAccessReview',
        spec: {
          resourceAttributes: {
            verb: input.verb,
            group: resource.group,
            resource: resource.plural,
            subresource: input.subresource,
            name: input.name,
            namespace: inNamespace ? (input.namespace ?? client.defaultNamespace) : undefined,
          },
        },
      },
    });
    const { allowed, reason } = review.status;
    return { allowed, ...(reason && { reason }) };
  },
});

export const authWhoami = defineTool({
  mode,
  advanced: true,
  description: 'Show which user and groups these credentials authenticate as.',
  input: z.object({}),
  async run(_, { client }) {
    const review = await client.json('POST', '/apis/authentication.k8s.io/v1/selfsubjectreviews', {
      body: { apiVersion: 'authentication.k8s.io/v1', kind: 'SelfSubjectReview' },
    });
    return review.status.userInfo;
  },
});
