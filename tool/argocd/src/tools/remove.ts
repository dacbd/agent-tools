import { pollUntil, segment, ToolError } from '@agent-tools/core';
import { findResource, getApp, resourceQuery } from '../application.js';
import { appPath, repoPath } from '../client.js';
import { app, appset, defineTool, resource, ToolMode, z } from '../define.js';
import { presentRef } from '../present.js';
import type { Application } from '../types.js';

const mode = ToolMode.Destructive;

export const appDelete = defineTool({
  mode,
  description:
    'Delete an application together with everything it has deployed, or only the application itself.',
  input: z.object({
    ...app,
    cascade: z
      .boolean()
      .optional()
      .describe('Defaults to true. Set to false to leave the deployed resources in the cluster'),
    propagationPolicy: z
      .enum(['foreground', 'background'])
      .optional()
      .describe(
        'With cascade: whether the application stays until its resources are gone ("foreground", the default)',
      ),
    timeoutSeconds: z
      .int()
      .min(0)
      .max(600)
      .optional()
      .describe('How long to wait until it is gone. Defaults to 30'),
  }),
  async run({ name, appNamespace, cascade, propagationPolicy, timeoutSeconds }, { client, signal }) {
    const { spec, metadata } = await getApp(client, { name, appNamespace });
    // With the right project, the server says "not found" instead of "permission denied" later on.
    const query = { appNamespace, project: spec.project };
    await client.request('DELETE', appPath(name), {
      query: { ...query, cascade: cascade ?? true, propagationPolicy },
    });
    const { done } = await pollUntil(timeoutSeconds ?? 30, signal, async () => {
      const current = await client.get<Application>(appPath(name), query).catch((error) => {
        if (error instanceof ToolError && error.details.reason === 'NotFound') return undefined;
        throw error;
      });
      // An application recreated under the same name is not the one that was deleted.
      return { done: current?.metadata.uid !== metadata.uid };
    });
    return {
      action: done ? 'deleted' : 'terminating',
      name,
      deployedResources: cascade === false ? 'kept' : 'deleted with it',
      ...(!done && { hint: 'Its resources are still being removed. Check again with argocd_app_get' }),
    };
  },
});

export const appDeleteResource = defineTool({
  mode,
  advanced: true,
  description:
    'Delete one resource of an application from the cluster. If it is still in the source, the next sync creates it again.',
  input: z.object({
    ...app,
    resource,
    dependents: z
      .enum(['delete', 'orphan'])
      .optional()
      .describe('Whether to delete what the resource has created, such as pods. Defaults to "delete"'),
    force: z.boolean().optional().describe('Do not give it time to shut down'),
  }),
  async run(input, { client }) {
    const target = await findResource(client, input, input.resource);
    await client.request('DELETE', appPath(input.name, 'resource'), {
      query: {
        ...resourceQuery(input, target),
        force: input.force,
        orphan: input.dependents === 'orphan' || undefined,
      },
    });
    return { action: 'deleted', application: input.name, resource: presentRef(target) };
  },
});

export const appsetDelete = defineTool({
  mode,
  advanced: true,
  description:
    'Delete an ApplicationSet. This also deletes the applications it generated and what they deployed, unless it is configured to preserve them.',
  input: z.object(appset),
  async run({ name, appsetNamespace }, { client }) {
    const path = `/api/v1/applicationsets/${segment('ApplicationSet name', name)}`;
    await client.request('DELETE', path, { query: { appsetNamespace } });
    return { action: 'deleted', name };
  },
});

export const projDelete = defineTool({
  mode,
  advanced: true,
  description: 'Delete a project. Argo CD refuses this while applications belong to it.',
  input: z.object({ name: z.string().min(1) }),
  async run({ name }, { client }) {
    await client.request('DELETE', `/api/v1/projects/${segment('project name', name)}`);
    return { action: 'deleted', name };
  },
});

export const repoDelete = defineTool({
  mode,
  advanced: true,
  description:
    'Disconnect a repository and forget its credentials. Applications that need them can no longer be synced.',
  input: z.object({
    repoURL: z.string().min(1),
    project: z.string().min(1).optional().describe('For a repository that belongs to a project'),
  }),
  async run({ repoURL, project }, { client }) {
    await client.request('DELETE', repoPath(repoURL), { query: { appProject: project } });
    return { action: 'deleted', repoURL };
  },
});
