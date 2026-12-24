import { diffValues, pollUntil, segment } from '@agent-tools/core';
import { findResource, getApp, getTree, isSettled, resourceQuery } from '../application.js';
import { appPath } from '../client.js';
import { app, defineTool, resource, ToolMode, z } from '../define.js';
import {
  presentApp,
  presentObject,
  presentRef,
  presentRevision,
  presentSource,
  presentStatus,
} from '../present.js';
import type { Application, ResourceDiff, ResourceNode, ResourceRef, ResourceStatus } from '../types.js';

const MAX_LOG_CHARACTERS = 50_000;

/** Limits what the server sends for a list, which otherwise includes every resource of every application. */
const LIST_FIELDS = [
  'metadata.name',
  'metadata.namespace',
  'spec',
  'status.sync.status',
  'status.health',
  'status.operationState.phase',
  'status.conditions',
]
  .map((field) => `items.${field}`)
  .join(',');

const mode = ToolMode.ReadOnly;

export const list = defineTool({
  mode,
  description:
    'List applications with their sync and health status. Use argocd_app_get to find out more about one.',
  input: z.object({
    project: z.string().min(1).optional(),
    labelSelector: z.string().min(1).optional().describe('e.g. "team=payments,tier!=cache"'),
    repoURL: z.string().min(1).optional().describe('Only applications deployed from this repository'),
    search: z.string().min(1).optional().describe('Only applications whose name contains this text'),
    sync: z.enum(['Synced', 'OutOfSync', 'Unknown']).optional(),
    health: z.enum(['Healthy', 'Progressing', 'Degraded', 'Suspended', 'Missing', 'Unknown']).optional(),
    appNamespace: app.appNamespace.describe('Only applications in this namespace'),
    limit: z.int().min(1).max(500).optional().describe('Defaults to 100'),
  }),
  async run(input, { client }) {
    const { items } = await client.get<{ items: Application[] | null }>('/api/v1/applications', {
      projects: input.project,
      selector: input.labelSelector,
      repo: input.repoURL,
      appNamespace: input.appNamespace,
      fields: LIST_FIELDS,
    });
    const search = input.search?.toLowerCase() ?? '';
    const matches = (items ?? [])
      .map(({ metadata, spec, status }) => ({
        name: metadata.name,
        namespace: metadata.namespace,
        project: spec.project,
        sync: status?.sync?.status || 'Unknown',
        health: status?.health?.status || 'Unknown',
        ...(status?.operationState && { lastOperation: status.operationState.phase }),
        ...(status?.conditions?.length && { conditions: status.conditions.map(({ type }) => type) }),
        destination: spec.destination,
        sources: (spec.sources ?? [spec.source]).map((source) => source && presentSource(source)),
      }))
      .filter(
        ({ name, sync, health }) =>
          name.toLowerCase().includes(search) &&
          (!input.sync || sync === input.sync) &&
          (!input.health || health === input.health),
      );
    const limited = matches.slice(0, input.limit ?? 100);
    return { count: matches.length, ...omitted(matches, limited), applications: limited };
  },
});

function omitted(all: unknown[], shown: unknown[]) {
  return all.length > shown.length && { omitted: all.length - shown.length };
}

export const get = defineTool({
  mode,
  description:
    'Show one application: where it is deployed from and to, its sync and health status, its last operation, and the resources that need attention.',
  input: z.object({
    ...app,
    output: z
      .enum(['summary', 'full'])
      .optional()
      .describe('"summary" (default), or "full" for the complete Application object'),
  }),
  async run(input, { client }) {
    const found = await getApp(client, input);
    return input.output === 'full' ? presentObject(found) : presentApp(found);
  },
});

export const resources = defineTool({
  mode,
  description:
    'List the resources of an application and everything they created, such as the pods of a deployment, with sync and health status.',
  input: z.object({
    ...app,
    kind: z.string().min(1).optional().describe('Only this kind, e.g. "Pod"'),
    resourceName: z.string().min(1).optional().describe('Only resources whose name contains this text'),
    onlyUnhealthy: z.boolean().optional().describe('Only resources that are out of sync or not healthy'),
    orphaned: z
      .boolean()
      .optional()
      .describe('List resources that no application manages instead, if the project monitors them'),
    limit: z.int().min(1).max(1_000).optional().describe('Defaults to 200'),
  }),
  async run(input, { client }) {
    const [tree, { status }] = await Promise.all([getTree(client, input), getApp(client, input)]);
    const managed = new Map((status?.resources ?? []).map((each) => [keyOf(each), each]));
    const nodes = (input.orphaned ? tree.orphanedNodes : tree.nodes) ?? [];
    const present = new Set(nodes.map(keyOf));
    // The tree only has what exists.
    const missing = input.orphaned ? [] : [...managed.values()].filter((each) => !present.has(keyOf(each)));

    const matches = [...nodes, ...missing]
      .map((node) => presentNode(node, managed.get(keyOf(node))))
      .filter(
        ({ kind, name, sync, health }) =>
          (!input.kind || kind.toLowerCase() === input.kind.toLowerCase()) &&
          (!input.resourceName || name.includes(input.resourceName)) &&
          (!input.onlyUnhealthy || sync === 'OutOfSync' || (health && health !== 'Healthy')),
      );
    const limited = matches.slice(0, input.limit ?? 200);
    return { count: matches.length, ...omitted(matches, limited), resources: limited };
  },
});

function keyOf({ group = '', kind, namespace = '', name }: ResourceRef): string {
  return [group, kind, namespace, name].join('/');
}

function presentNode(node: ResourceNode, managed: ResourceStatus | undefined) {
  const health = node.health ?? managed?.health;
  const [parent] = node.parentRefs ?? [];
  return {
    ...presentRef(node),
    ...(managed?.status && { sync: managed.status }),
    ...(health?.status && { health: health.status }),
    ...(health?.message && { healthMessage: health.message }),
    ...(managed?.requiresPruning && { requiresPruning: true }),
    ...(parent && { createdBy: `${parent.kind}/${parent.name}` }),
    // For example the status and restart count of a pod.
    ...(node.info?.length && {
      info: Object.fromEntries(node.info.map(({ name, value }) => [name, value])),
    }),
    ...(node.images?.length && { images: node.images }),
    ...(node.createdAt && { createdAt: node.createdAt }),
  };
}

export const diff = defineTool({
  mode,
  description:
    'Show what syncing an application would change in the cluster. "prune" marks resources that are no longer in the source; they are only deleted by a sync with pruning.',
  input: z.object({
    ...app,
    kind: z.string().min(1).optional().describe('Only this kind'),
    resourceName: z.string().min(1).optional().describe('Only the resource with this name'),
    limit: z.int().min(1).max(200).optional().describe('Number of differing resources. Defaults to 50'),
  }),
  async run(input, { client }) {
    const { items } = await client.get<{ items?: ResourceDiff[] }>(appPath(input.name, 'managed-resources'), {
      appNamespace: input.appNamespace,
      kind: input.kind,
      name: input.resourceName,
    });
    const differences = (items ?? []).filter(({ hook }) => !hook).flatMap(presentDiff);
    const limited = differences.slice(0, input.limit ?? 50);
    return { count: differences.length, ...omitted(differences, limited), resources: limited };
  },
});

function presentDiff(item: ResourceDiff) {
  const live = parseState(item.normalizedLiveState);
  const target = parseState(item.targetState);
  if (live && !target) return [{ ...presentRef(item), change: 'prune' }];
  if (!live && target) return [{ ...presentRef(item), change: 'create', manifest: target }];
  const changes = diffValues(live, parseState(item.predictedLiveState));
  return item.modified && changes.length > 0 ? [{ ...presentRef(item), change: 'update', changes }] : [];
}

function parseState(state: string | undefined) {
  const object = state && JSON.parse(state);
  return object ? presentObject(object) : undefined;
}

export const history = defineTool({
  mode,
  description:
    'List the past deployments of an application, newest first. The first one is current. Their ids are for argocd_app_rollback.',
  input: z.object(app),
  async run(input, { client }) {
    const { status } = await getApp(client, input);
    return {
      deployments: (status?.history ?? []).toReversed().map((deployment) => ({
        id: deployment.id,
        deployedAt: deployment.deployedAt,
        ...presentRevision(deployment),
        initiatedBy:
          deployment.initiatedBy?.username ||
          (deployment.initiatedBy?.automated ? 'automated sync' : undefined),
        ...(deployment.sources
          ? { sources: deployment.sources.map(presentSource) }
          : { source: deployment.source && presentSource(deployment.source) }),
      })),
    };
  },
});

interface LogEntry {
  content?: string;
  podName?: string;
  timeStampStr?: string;
  last?: boolean;
}

export const logs = defineTool({
  mode,
  description:
    'Read the most recent log lines of a pod of an application, or of all pods of a workload. Lines of several pods are merged by time.',
  input: z.object({
    ...app,
    kind: z.string().min(1).optional().describe('Kind to read the logs of. Defaults to "Pod"'),
    resourceName: z.string().min(1).describe('Name of the pod or workload'),
    namespace: z.string().min(1).optional().describe('Namespace of the pod or workload'),
    container: z.string().min(1).optional().describe('Required when pods have more than one container'),
    tailLines: z
      .int()
      .min(1)
      .max(5_000)
      .optional()
      .describe('Lines from the end of the log of each pod. Defaults to 100'),
    sinceSeconds: z.int().min(1).optional().describe('Only lines newer than this many seconds'),
    filter: z
      .string()
      .min(1)
      .optional()
      .describe('Of those lines, only the ones containing this text. Start with "!" for the ones without it'),
    previous: z
      .boolean()
      .optional()
      .describe('Read the previous, terminated instance. Use this for crash-looping containers'),
    timestamps: z.boolean().optional().describe('Prefix each line with its timestamp'),
  }),
  async run(input, { client }) {
    // Also makes sure that nothing found is not mistaken for nothing logged.
    const target = await findResource(client, input, {
      kind: input.kind ?? 'Pod',
      name: input.resourceName,
      namespace: input.namespace,
    });
    const { version: _, ...query } = resourceQuery(input, target);
    const entries = await client.stream<LogEntry>(appPath(input.name, 'logs'), {
      ...query,
      container: input.container,
      tailLines: input.tailLines ?? 100,
      sinceSeconds: input.sinceSeconds,
      filter: input.filter,
      previous: input.previous,
      follow: false,
    });
    const lines = entries.filter(({ last }) => !last);
    const pods = [...new Set(lines.flatMap(({ podName }) => podName || []))];
    const text = lines
      .map(({ content = '', podName, timeStampStr }) =>
        [
          ...(pods.length > 1 ? [`[${podName}]`] : []),
          ...(input.timestamps ? [timeStampStr] : []),
          content,
        ].join(' '),
      )
      .join('\n');
    const truncated = text.length > MAX_LOG_CHARACTERS;
    return {
      pods,
      // The end of a log is the part worth keeping.
      logs: truncated ? text.slice(-MAX_LOG_CHARACTERS) : text,
      ...(truncated && { truncated: `Only the last ${MAX_LOG_CHARACTERS} characters are shown` }),
    };
  },
});

interface KubeEvent {
  type?: string;
  reason?: string;
  message?: string;
  count?: number;
  firstTimestamp?: string | null;
  lastTimestamp?: string | null;
  eventTime?: string | null;
}

export const events = defineTool({
  mode,
  description: 'List recent events, oldest first, about an application itself or about one of its resources.',
  input: z.object({
    ...app,
    resource: resource.optional(),
    limit: z.int().min(1).max(200).optional().describe('Number of most recent events. Defaults to 50'),
  }),
  async run(input, { client }) {
    const target = input.resource && (await findResource(client, input, input.resource));
    const { items } = await client.get<{ items: KubeEvent[] | null }>(appPath(input.name, 'events'), {
      appNamespace: input.appNamespace,
      resourceName: target?.name,
      resourceNamespace: target?.namespace,
      resourceUID: target?.uid,
    });
    const found = (items ?? [])
      .map((event) => ({
        time: event.lastTimestamp || event.eventTime || event.firstTimestamp || '',
        type: event.type,
        reason: event.reason,
        message: event.message,
        ...((event.count ?? 1) > 1 && { count: event.count }),
      }))
      .sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
    const limited = found.slice(-(input.limit ?? 50));
    return { ...omitted(found, limited), events: limited };
  },
});

export const wait = defineTool({
  mode,
  description:
    'Wait until an application is synced and healthy and nothing is in progress. Returns met: false with the current status if that does not happen in time.',
  input: z.object({
    ...app,
    for: z
      .array(z.enum(['operation', 'sync', 'health']))
      .min(1)
      .optional()
      .describe(
        'Wait only for the current operation to finish, for "Synced", or for "Healthy". Defaults to all',
      ),
    timeoutSeconds: z.int().min(0).max(600).optional().describe('Defaults to 60'),
  }),
  async run(input, { client, signal }) {
    const wanted = input.for ?? ['operation', 'sync', 'health'];
    const { done, latest } = await pollUntil(input.timeoutSeconds ?? 60, signal, async () => {
      const latest = await getApp(client, input);
      const met = {
        operation: isSettled(latest),
        sync: latest.status?.sync?.status === 'Synced',
        health: latest.status?.health?.status === 'Healthy',
      };
      return { latest, done: wanted.every((each) => met[each]) };
    });
    return { met: done, name: input.name, ...presentStatus(latest) };
  },
});

export const getResource = defineTool({
  mode,
  advanced: true,
  description: 'Show the live manifest of one resource of an application. Secret values are hidden.',
  input: z.object({ ...app, resource }),
  async run(input, { client }) {
    const target = await findResource(client, input, input.resource);
    const { manifest } = await client.get<{ manifest: string }>(
      appPath(input.name, 'resource'),
      resourceQuery(input, target),
    );
    return presentObject(JSON.parse(manifest));
  },
});

export const manifests = defineTool({
  mode,
  advanced: true,
  description:
    'Render the manifests of an application from its source, without looking at the cluster. Secret values are hidden.',
  input: z.object({
    ...app,
    revision: z
      .string()
      .min(1)
      .optional()
      .describe('Render another revision than the one deployed, for an application with a single source'),
    kind: z.string().min(1).optional().describe('Only this kind'),
    limit: z.int().min(1).max(200).optional().describe('Defaults to 50'),
  }),
  async run(input, { client }) {
    const { manifests } = await client.get<{ manifests?: string[] }>(appPath(input.name, 'manifests'), {
      appNamespace: input.appNamespace,
      revision: input.revision,
    });
    const matches = (manifests ?? [])
      .map((manifest) => JSON.parse(manifest))
      .filter(({ kind }) => !input.kind || kind.toLowerCase() === input.kind.toLowerCase());
    const limited = matches.slice(0, input.limit ?? 50);
    return { count: matches.length, ...omitted(matches, limited), manifests: limited };
  },
});

export const revision = defineTool({
  mode,
  advanced: true,
  description: 'Show the author, date and message of a Git commit that an application was deployed from.',
  input: z.object({
    ...app,
    revision: z.string().min(1).describe('Full commit hash, e.g. from argocd_app_history'),
    sourceIndex: z
      .int()
      .min(0)
      .optional()
      .describe('For applications with several sources: which one, counting from 0'),
  }),
  run: ({ name, revision, ...query }, { client }) =>
    client.get(appPath(name, 'revisions', segment('revision', revision), 'metadata'), query),
});

interface Action {
  name: string;
  disabled?: boolean;
  params?: { name: string }[];
}

export const actions = defineTool({
  mode,
  advanced: true,
  description: 'List the actions that argocd_app_run_action can run on a resource of an application.',
  input: z.object({ ...app, resource }),
  async run(input, { client }) {
    const target = await findResource(client, input, input.resource);
    const { actions } = await client.get<{ actions?: Action[] }>(
      appPath(input.name, 'resource', 'actions'),
      resourceQuery(input, target),
    );
    return {
      actions: (actions ?? []).map(({ name, disabled, params }) => ({
        name,
        available: !disabled,
        ...(params?.length && { parameters: params.map(({ name }) => name) }),
      })),
    };
  },
});

export const syncWindows = defineTool({
  mode,
  advanced: true,
  description: 'Show whether an application may be synced right now, and the sync windows that decide it.',
  input: z.object(app),
  run: ({ name, appNamespace }, { client }) => client.get(appPath(name, 'syncwindows'), { appNamespace }),
});
