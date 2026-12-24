import { badRequest, diffValues, ToolError } from '@agent-tools/core';
import type { KubeClient } from '../client.js';
import { defineTool, dryRun, namespace, objectName, resourceType, ToolMode, z } from '../define.js';
import { isSecret, presentObject, redactValue, written } from '../present.js';
import type { ApiResource, KubeObject } from '../types.js';
import { formatSelector, getPodTemplate, templateType } from '../workload.js';

const mode = ToolMode.Create;

const manifest = z
  .looseObject({
    apiVersion: z.string().min(1).describe('e.g. "apps/v1"'),
    kind: z.string().min(1).describe('e.g. "Deployment"'),
    metadata: z.looseObject({
      name: z.string().min(1).optional(),
      namespace: z.string().min(1).optional(),
    }),
  })
  .describe('A complete Kubernetes manifest, as a JSON object');

const stringMap = z.record(z.string(), z.string());

function requireName(object: KubeObject): string {
  const name = object.metadata?.name;
  if (!name) throw badRequest('metadata.name is required');
  return name;
}

/** Creates an object the tool composed itself. */
async function createObject(client: KubeClient, object: KubeObject, options: { dryRun?: boolean }) {
  const resource = await client.resolveKind(object.apiVersion ?? 'v1', object.kind ?? '');
  return written('created', await client.create(resource, object, options), resource, options.dryRun);
}

export const create = defineTool({
  mode,
  description:
    'Create one object from a manifest. Fails if it already exists; use apply to create or update.',
  input: z.object({ manifest, dryRun }),
  run: (input, { client }) => createObject(client, input.manifest, input),
});

export const apply = defineTool({
  mode,
  description:
    'Create or update one object from a manifest, using server-side apply. Only fields in the manifest are changed. To keep a field you applied before, include it again: leaving it out removes it.',
  input: z.object({
    manifest,
    force: z
      .boolean()
      .optional()
      .describe('Take over fields that another tool or user manages, instead of failing with a conflict'),
    dryRun,
  }),
  async run(input, { client }) {
    const resource = await client.resolveKind(input.manifest.apiVersion, input.manifest.kind);
    const before = await getLive(client, resource, input.manifest);
    const after = await applyManifest(client, resource, input.manifest, input).catch((error) => {
      if (!(error instanceof ToolError) || error.details.code !== 409) throw error;
      const hint =
        'Something else manages these fields. Leave them out, or set force to true to take them over';
      throw new ToolError({ ...error.details, hint });
    });
    // A dry run never changes the resourceVersion, so it cannot tell these apart.
    const unchanged = !input.dryRun && before?.metadata?.resourceVersion === after.metadata?.resourceVersion;
    const action = !before ? 'created' : unchanged ? 'unchanged' : 'configured';
    return written(action, after, resource, input.dryRun);
  },
});

function getLive(client: KubeClient, resource: ApiResource, object: KubeObject) {
  return client.getOrUndefined(resource, requireName(object), object.metadata?.namespace);
}

function applyManifest(
  client: KubeClient,
  resource: ApiResource,
  object: KubeObject,
  options: { dryRun?: boolean; force?: boolean },
) {
  const target = { name: requireName(object), namespace: object.metadata?.namespace };
  return client.patch(resource, target, 'apply', object, options);
}

export const diff = defineTool({
  mode,
  advanced: true,
  description:
    'Show what applying a manifest would change, without changing anything. Paths are JSON pointers.',
  input: z.object({ manifest }),
  async run(input, { client }) {
    const resource = await client.resolveKind(input.manifest.apiVersion, input.manifest.kind);
    const [live, merged] = await Promise.all([
      getLive(client, resource, input.manifest),
      applyManifest(client, resource, input.manifest, { dryRun: true, force: true }),
    ]);
    if (!live) return { exists: false, object: presentObject(merged, resource) };

    const comparable = ({ metadata, ...rest }: KubeObject) => {
      const { managedFields: _, resourceVersion: __, generation: ___, ...kept } = metadata ?? {};
      return { ...rest, metadata: kept };
    };
    let changes = diffValues(comparable(live), comparable(merged));
    if (isSecret(resource)) {
      // Compared before redacting, so that a changed value is still reported.
      changes = changes.map(({ path, ...change }) => ({
        path,
        ...('from' in change && { from: redactValue(change.from) }),
        ...('to' in change && { to: redactValue(change.to) }),
      }));
    }
    return { exists: true, changed: changes.length > 0, changes };
  },
});

export const replace = defineTool({
  mode,
  advanced: true,
  description:
    'Replace an existing object with a complete manifest. Fields left out are removed. Include metadata.resourceVersion to fail if it changed in the meantime.',
  input: z.object({ manifest, dryRun }),
  async run(input, { client }) {
    requireName(input.manifest);
    const resource = await client.resolveKind(input.manifest.apiVersion, input.manifest.kind);
    const updated = await client.replace(resource, input.manifest, input);
    return written('replaced', updated, resource, input.dryRun);
  },
});

export const patch = defineTool({
  mode,
  advanced: true,
  description: 'Change individual fields of an existing object.',
  input: z.object({
    resource: resourceType,
    name: objectName,
    namespace,
    type: z
      .enum(['strategic', 'merge', 'json'])
      .optional()
      .describe(
        '"strategic" (default) merges lists such as containers by name, but does not work on custom resources. "merge" replaces lists entirely. "json" takes a list of JSON Patch operations',
      ),
    patch: z
      .union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))])
      .describe('A partial object, or for type "json" a list of operations'),
    dryRun,
  }),
  async run(input, { client }) {
    if ((input.type === 'json') !== Array.isArray(input.patch)) {
      throw badRequest('patch must be a list for type "json" and an object for the other types');
    }
    const resource = await client.resolve(input.resource);
    const type = input.type === 'json' ? 'jsonPatch' : (input.type ?? 'strategic');
    const updated = await client.patch(resource, input, type, input.patch, input).catch((error) => {
      if (!(error instanceof ToolError) || error.details.code !== 415) throw error;
      throw new ToolError({ ...error.details, hint: 'Use type "merge" for custom resources' });
    });
    return written('patched', updated, resource, input.dryRun);
  },
});

export const setImage = defineTool({
  mode,
  description: 'Change the image of one or more containers in a workload, which rolls out new pods.',
  input: z.object({
    resource: templateType,
    name: objectName,
    namespace,
    images: z.array(z.object({ container: z.string().min(1), image: z.string().min(1) })).min(1),
    dryRun,
  }),
  async run(input, { client }) {
    const { resource, patchFor } = await getPodTemplate(client, input.resource, input.name, input.namespace);
    const change = patchFor(input.images.map(({ container, image }) => ({ name: container, image })));
    const updated = await client.patch(resource, input, 'strategic', change, input);
    return written('image updated', updated, resource, input.dryRun);
  },
});

export const setEnv = defineTool({
  mode,
  advanced: true,
  description: 'Set or remove environment variables of a container in a workload, which rolls out new pods.',
  input: z.object({
    resource: templateType,
    name: objectName,
    namespace,
    container: z.string().min(1),
    set: stringMap.optional().describe('Variables to add or change'),
    remove: z.array(z.string().min(1)).optional().describe('Names of variables to remove'),
    dryRun,
  }),
  async run(input, { client }) {
    const env = [
      // Clearing valueFrom matters when the variable used to come from a Secret or ConfigMap.
      ...Object.entries(input.set ?? {}).map(([name, value]) => ({ name, value, valueFrom: null })),
      ...(input.remove ?? []).map((name) => ({ name, $patch: 'delete' })),
    ];
    if (env.length === 0) throw badRequest('Nothing to set or remove');
    const { resource, patchFor } = await getPodTemplate(client, input.resource, input.name, input.namespace);
    const change = patchFor([{ name: input.container, env }]);
    const updated = await client.patch(resource, input, 'strategic', change, input);
    return written('env updated', updated, resource, input.dryRun);
  },
});

export const setResources = defineTool({
  mode,
  advanced: true,
  description:
    'Set the CPU and memory requests or limits of a container in a workload, which rolls out new pods.',
  input: z.object({
    resource: templateType,
    name: objectName,
    namespace,
    container: z.string().min(1),
    requests: stringMap.optional().describe('e.g. {"cpu": "100m", "memory": "128Mi"}'),
    limits: stringMap.optional().describe('e.g. {"memory": "256Mi"}'),
    dryRun,
  }),
  async run(input, { client }) {
    const { requests, limits } = input;
    if (!requests && !limits) throw badRequest('Either requests or limits is required');
    const { resource, patchFor } = await getPodTemplate(client, input.resource, input.name, input.namespace);
    const change = patchFor([{ name: input.container, resources: { requests, limits } }]);
    const updated = await client.patch(resource, input, 'strategic', change, input);
    return written('resources updated', updated, resource, input.dryRun);
  },
});

function metadataTool(field: 'labels' | 'annotations') {
  return defineTool({
    mode,
    advanced: true,
    description: `Add, change or remove ${field} of an object.`,
    input: z.object({
      resource: resourceType,
      name: objectName,
      namespace,
      set: stringMap.optional().describe(`The ${field} to add or change`),
      remove: z.array(z.string().min(1)).optional().describe(`Keys of ${field} to remove`),
      overwrite: z.boolean().optional().describe('Allow changing the value of an existing key'),
      dryRun,
    }),
    async run(input, { client }) {
      const { set = {}, remove = [] } = input;
      if (Object.keys(set).length + remove.length === 0) throw badRequest('Nothing to set or remove');
      const resource = await client.resolve(input.resource);
      if (!input.overwrite) {
        const existing = (await client.get(resource, input.name, input.namespace)).metadata?.[field] ?? {};
        const clash = Object.keys(set).find((key) => key in existing && existing[key] !== set[key]);
        if (clash) {
          throw badRequest(
            `"${clash}" is already set to "${existing[clash]}"`,
            'Set overwrite to true to change it',
          );
        }
      }
      const change = { ...set, ...Object.fromEntries(remove.map((key) => [key, null])) };
      const updated = await client.patch(resource, input, 'merge', { metadata: { [field]: change } }, input);
      return {
        ...written(`${field} updated`, updated, resource, input.dryRun),
        [field]: presentObject(updated, resource).metadata?.[field] ?? {},
      };
    },
  });
}

export const label = metadataTool('labels');
export const annotate = metadataTool('annotations');

const taintEffect = z.enum(['NoSchedule', 'PreferNoSchedule', 'NoExecute']);

export const taint = defineTool({
  mode,
  advanced: true,
  description:
    'Add or remove taints of a node. The NoExecute effect evicts running pods that do not tolerate the taint.',
  input: z.object({
    node: z.string().min(1).describe('Node name'),
    add: z
      .array(z.object({ key: z.string().min(1), value: z.string().optional(), effect: taintEffect }))
      .optional(),
    remove: z
      .array(z.object({ key: z.string().min(1), effect: taintEffect.optional() }))
      .optional()
      .describe('Without an effect, every taint with the key is removed'),
    dryRun,
  }),
  async run({ node: name, add = [], remove = [], dryRun }, { client }) {
    if (add.length + remove.length === 0) throw badRequest('Nothing to add or remove');
    const resource = await client.resolveKind('v1', 'Node');
    const node = await client.get(resource, name);
    const existing: { key: string; effect: string }[] = node.spec.taints ?? [];
    const replaced = [...add, ...remove];
    const kept = existing.filter(
      (current) =>
        !replaced.some(
          ({ key, effect }) => key === current.key && (effect === undefined || effect === current.effect),
        ),
    );
    const change = {
      // The list is replaced as a whole, so fail if it changed since it was read.
      metadata: { resourceVersion: node.metadata?.resourceVersion },
      spec: { taints: [...kept, ...add] },
    };
    const updated = await client.patch(resource, { name }, 'merge', change, { dryRun });
    return { ...written('tainted', updated, resource, dryRun), taints: updated.spec.taints ?? [] };
  },
});

export const run = defineTool({
  mode,
  advanced: true,
  description: 'Create a single pod that runs an image.',
  input: z.object({
    name: objectName,
    namespace,
    image: z.string().min(1),
    command: z.array(z.string()).optional().describe("Overrides the image's entrypoint"),
    args: z.array(z.string()).optional(),
    env: stringMap.optional(),
    labels: stringMap.optional().describe('Defaults to {"run": <name>}'),
    port: z.int().min(1).max(65_535).optional(),
    restartPolicy: z.enum(['Always', 'OnFailure', 'Never']).optional().describe('Defaults to "Always"'),
    dryRun,
  }),
  run(input, { client }) {
    const { name, namespace, image, command, args, env, labels, port, restartPolicy } = input;
    const container = {
      name,
      image,
      command,
      args,
      env: env && Object.entries(env).map(([name, value]) => ({ name, value })),
      ports: port && [{ containerPort: port }],
    };
    const pod = {
      apiVersion: 'v1',
      kind: 'Pod',
      metadata: { name, namespace, labels: labels ?? { run: name } },
      spec: { containers: [container], restartPolicy },
    };
    return createObject(client, pod, input);
  },
});

export const expose = defineTool({
  mode,
  advanced: true,
  description: 'Create a service that sends traffic to the pods of an existing workload, pod or service.',
  input: z.object({
    resource: z.enum(['deployment', 'statefulset', 'replicaset', 'pod', 'service']),
    name: objectName,
    namespace,
    serviceName: z.string().min(1).optional().describe('Defaults to the name of the exposed object'),
    port: z.int().min(1).max(65_535),
    targetPort: z
      .union([z.int().min(1).max(65_535), z.string().min(1)])
      .optional()
      .describe('Port number or name on the pods. Defaults to port'),
    protocol: z.enum(['TCP', 'UDP', 'SCTP']).optional().describe('Defaults to "TCP"'),
    type: z.enum(['ClusterIP', 'NodePort', 'LoadBalancer']).optional().describe('Defaults to "ClusterIP"'),
    dryRun,
  }),
  async run(input, { client }) {
    const { port, targetPort = port, protocol, type } = input;
    const source = await client.get(await client.resolve(input.resource), input.name, input.namespace);
    const service = {
      apiVersion: 'v1',
      kind: 'Service',
      metadata: { name: input.serviceName ?? input.name, namespace: source.metadata?.namespace },
      spec: { type, selector: podLabels(source), ports: [{ port, targetPort, protocol }] },
    };
    return createObject(client, service, input);
  },
});

function podLabels(source: KubeObject): Record<string, string> {
  const { kind, metadata, spec } = source;
  let labels = spec.selector?.matchLabels;
  if (kind === 'Pod') labels = metadata?.labels;
  if (kind === 'Service') labels = spec.selector;
  if (spec.selector?.matchExpressions?.length) {
    throw badRequest(
      `The selector "${formatSelector(spec.selector)}" cannot be used by a service, which only supports exact labels`,
    );
  }
  if (!labels || Object.keys(labels).length === 0) {
    throw badRequest(`${kind} "${metadata?.name}" has no labels to select pods by`);
  }
  return labels;
}

export const autoscale = defineTool({
  mode,
  advanced: true,
  description: 'Create a horizontal pod autoscaler that scales a workload on CPU usage.',
  input: z.object({
    resource: z.enum(['deployment', 'statefulset', 'replicaset']),
    name: objectName,
    namespace,
    minReplicas: z.int().min(1).optional().describe('Defaults to 1'),
    maxReplicas: z.int().min(1),
    cpuPercent: z
      .int()
      .min(1)
      .optional()
      .describe('Target average CPU usage, as a percentage of requests. Defaults to 80'),
    dryRun,
  }),
  async run(input, { client }) {
    const resource = await client.resolve(input.resource);
    const target = await client.get(resource, input.name, input.namespace);
    const autoscaler = {
      apiVersion: 'autoscaling/v2',
      kind: 'HorizontalPodAutoscaler',
      metadata: { name: input.name, namespace: target.metadata?.namespace },
      spec: {
        scaleTargetRef: { apiVersion: resource.groupVersion, kind: resource.kind, name: input.name },
        minReplicas: input.minReplicas,
        maxReplicas: input.maxReplicas,
        metrics: [
          {
            type: 'Resource',
            resource: {
              name: 'cpu',
              target: { type: 'Utilization', averageUtilization: input.cpuPercent ?? 80 },
            },
          },
        ],
      },
    };
    return createObject(client, autoscaler, input);
  },
});

export const createJob = defineTool({
  mode,
  advanced: true,
  description: 'Run a cron job now, by creating a job from it.',
  input: z.object({
    cronJob: z.string().min(1).describe('Name of the cron job'),
    name: objectName.describe('Name for the new job'),
    namespace,
    dryRun,
  }),
  async run(input, { client }) {
    const cronJob = await client.get(
      await client.resolveKind('batch/v1', 'CronJob'),
      input.cronJob,
      input.namespace,
    );
    const { metadata, spec } = cronJob.spec.jobTemplate;
    const job = {
      apiVersion: 'batch/v1',
      kind: 'Job',
      metadata: {
        name: input.name,
        namespace: cronJob.metadata?.namespace,
        labels: metadata?.labels,
        annotations: { ...metadata?.annotations, 'cronjob.kubernetes.io/instantiate': 'manual' },
        ownerReferences: [
          {
            apiVersion: 'batch/v1',
            kind: 'CronJob',
            name: input.cronJob,
            uid: cronJob.metadata?.uid,
            controller: true,
          },
        ],
      },
      spec,
    };
    return createObject(client, job, input);
  },
});

export const certificate = defineTool({
  mode,
  advanced: true,
  description:
    'Approve or deny a certificate signing request. Approving one grants its requester the identity in the certificate.',
  input: z.object({
    name: objectName,
    decision: z.enum(['approve', 'deny']),
    message: z.string().optional().describe('Why, recorded on the request'),
    dryRun,
  }),
  async run(input, { client }) {
    const resource = await client.resolveKind('certificates.k8s.io/v1', 'CertificateSigningRequest');
    const request = await client.get(resource, input.name);
    const type = input.decision === 'approve' ? 'Approved' : 'Denied';
    const conditions: { type: string }[] = request.status?.conditions ?? [];
    const decided = conditions.find((condition) => ['Approved', 'Denied'].includes(condition.type));
    if (decided) throw badRequest(`The request is already ${decided.type.toLowerCase()}`);
    const condition = {
      type,
      status: 'True',
      reason: `Agent${type}`,
      message: input.message ?? `${type} by an agent`,
    };
    const updated = await client.replace(
      resource,
      { ...request, status: { ...request.status, conditions: [...conditions, condition] } },
      { dryRun: input.dryRun, subresource: 'approval' },
    );
    return written(type.toLowerCase(), updated, resource, input.dryRun);
  },
});
