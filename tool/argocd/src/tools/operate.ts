import { badRequest } from '@agent-tools/core';
import { findResource, followOperation, getApp, resourceQuery } from '../application.js';
import { appPath } from '../client.js';
import { app, defineTool, operationTimeout, resource, ToolMode, z } from '../define.js';
import { presentRef, presentStatus } from '../present.js';
import type { Application } from '../types.js';

const mode = ToolMode.Operate;

const syncInput = {
  ...app,
  revision: z
    .string()
    .min(1)
    .optional()
    .describe('Deploy this branch, tag, commit or chart version once, instead of the configured one'),
  sourcePosition: z
    .int()
    .min(1)
    .optional()
    .describe('For applications with several sources: which one revision is for, counting from 1'),
  resources: z
    .array(
      z.object({
        kind: z.string().min(1),
        name: z.string().min(1),
        group: z.string().optional().describe('API group, e.g. "apps"'),
        namespace: z.string().min(1).optional(),
      }),
    )
    .min(1)
    .optional()
    .describe('Sync only these resources. This skips hooks and is not recorded in the history'),
  dryRun: z.boolean().optional().describe('Try it without changing anything in the cluster'),
  timeoutSeconds: operationTimeout,
};

/** Syncing is one request, but how much harm it can do depends on its options. */
function syncTool(
  definition: { mode: ToolMode; advanced?: boolean; description: string },
  options: { prune?: boolean; mayForce?: boolean },
) {
  const { mayForce } = options;
  return defineTool({
    ...definition,
    input: z.object({
      ...syncInput,
      ...(mayForce && {
        force: z.boolean().optional().describe('Delete and recreate resources that cannot be updated'),
        replace: z.boolean().optional().describe('Replace resources instead of merging the changes'),
        prune: z.boolean().optional().describe('Also delete resources that are no longer in the source'),
      }),
    }),
    async run(input, context) {
      const { force, replace, prune } = input as { force?: boolean; replace?: boolean; prune?: boolean };
      if (mayForce && !force && !replace) throw badRequest('Set force, replace or both');

      const { spec } = input.revision || replace ? await getApp(context.client, input) : {};
      if (input.revision && spec?.sources && !input.sourcePosition) {
        throw badRequest(
          'This application has several sources',
          `Set sourcePosition, from 1 to ${spec.sources.length}`,
        );
      }
      const requested = await context.client.request<Application>('POST', appPath(input.name, 'sync'), {
        body: {
          appNamespace: input.appNamespace,
          ...(spec?.sources
            ? input.revision && { revisions: [input.revision], sourcePositions: [input.sourcePosition] }
            : { revision: input.revision }),
          resources: input.resources,
          dryRun: input.dryRun,
          prune: options.prune || prune || false,
          ...(force && { strategy: { hook: { force: true } } }),
          // These take the place of the application's own options, so they have to include them.
          ...(replace && {
            syncOptions: { items: [...(spec?.syncPolicy?.syncOptions ?? []), 'Replace=true'] },
          }),
        },
      });
      return followOperation(context, input, requested, input.timeoutSeconds);
    },
  });
}

export const sync = syncTool(
  {
    mode,
    description:
      'Deploy an application: bring the cluster in line with its source, and report how that went. Resources that are no longer in the source are left alone.',
  },
  {},
);

export const prune = syncTool(
  {
    mode: ToolMode.Destructive,
    description:
      'Sync an application and delete its resources that are no longer in the source. Look at argocd_app_diff first to see which ones those are.',
  },
  { prune: true },
);

export const syncForce = syncTool(
  {
    mode: ToolMode.Destructive,
    advanced: true,
    description:
      'Sync an application while replacing or recreating resources, for changes that Kubernetes refuses otherwise. This can cause downtime and data loss.',
  },
  { mayForce: true },
);

export const rollback = defineTool({
  mode,
  description:
    'Deploy a past version of an application again. The configured revision stays the same, so the application is out of sync afterwards. Not possible while automated syncing is on.',
  input: z.object({
    ...app,
    id: z
      .int()
      .min(0)
      .optional()
      .describe('Deployment id from argocd_app_history. Defaults to the one before the current'),
    dryRun: syncInput.dryRun,
    timeoutSeconds: operationTimeout,
  }),
  async run(input, context) {
    const { client } = context;
    const id = input.id ?? (await getApp(client, input)).status?.history?.at(-2)?.id;
    if (id === undefined) throw badRequest('There is no previous deployment to go back to');
    const requested = await client.request<Application>('POST', appPath(input.name, 'rollback'), {
      body: { id, dryRun: input.dryRun, appNamespace: input.appNamespace },
    });
    return {
      toDeployment: id,
      ...(await followOperation(context, input, requested, input.timeoutSeconds)),
    };
  },
});

export const restart = defineTool({
  mode,
  description:
    'Restart the pods of a workload of an application, a few at a time, following its update strategy.',
  input: z.object({
    ...app,
    resource: resource.describe('A Deployment, StatefulSet, DaemonSet or Rollout of the application'),
  }),
  async run(input, { client }) {
    const target = await findResource(client, input, input.resource);
    const { appNamespace, ...query } = resourceQuery(input, target);
    await client.request('POST', appPath(input.name, 'resource', 'actions', 'v2'), {
      body: { ...query, appNamespace, action: 'restart' },
    });
    return { action: 'restarted', application: input.name, resource: presentRef(target) };
  },
});

/** Actions that come with Argo CD and do more harm than this mode allows. */
const WITHHELD_ACTIONS = ['delete', 'allow-data-loss'];

export const runAction = defineTool({
  mode,
  advanced: true,
  description:
    'Run an action that Argo CD offers for a kind of resource, such as "resume" on a Rollout or "create-job" on a CronJob. List them with argocd_app_actions.',
  input: z.object({
    ...app,
    resource,
    action: z.string().min(1),
    parameters: z.record(z.string(), z.string()).optional().describe('For actions that have parameters'),
  }),
  async run(input, { client }) {
    if (WITHHELD_ACTIONS.includes(input.action)) {
      throw badRequest(`The action "${input.action}" is not available through this tool`);
    }
    const target = await findResource(client, input, input.resource);
    await client.request('POST', appPath(input.name, 'resource', 'actions', 'v2'), {
      body: {
        ...resourceQuery(input, target),
        action: input.action,
        resourceActionParameters: Object.entries(input.parameters ?? {}).map(([name, value]) => ({
          name,
          value,
        })),
      },
    });
    return { action: input.action, application: input.name, resource: presentRef(target) };
  },
});

export const refresh = defineTool({
  mode,
  advanced: true,
  description:
    'Compare an application with its source right away instead of at the next interval. If automated syncing is on, this deploys what has changed.',
  input: z.object({
    ...app,
    hard: z.boolean().optional().describe('Also render the manifests again instead of using cached ones'),
  }),
  async run({ name, appNamespace, hard }, { client }) {
    const refreshed = await client.get<Application>(appPath(name), {
      appNamespace,
      refresh: hard ? 'hard' : 'normal',
    });
    return { action: 'refreshed', name, ...presentStatus(refreshed) };
  },
});

export const terminate = defineTool({
  mode,
  advanced: true,
  description:
    'Stop the operation that is in progress for an application. What it has already changed stays changed.',
  input: z.object(app),
  async run({ name, appNamespace }, { client }) {
    await client.request('DELETE', appPath(name, 'operation'), { query: { appNamespace } });
    return { action: 'terminating', name };
  },
});
