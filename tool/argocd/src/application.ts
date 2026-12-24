import { badRequest, pollUntil, type ToolContext } from '@agent-tools/core';
import { type ArgocdClient, appPath } from './client.js';
import { presentOperation, presentRef, presentStatus } from './present.js';
import type { Application, ResourceNode, ResourceRef, ResourceTree } from './types.js';

export interface AppRef {
  name: string;
  appNamespace?: string;
}

export function getApp(client: ArgocdClient, { name, appNamespace }: AppRef): Promise<Application> {
  return client.get(appPath(name), { appNamespace });
}

export function getTree(client: ArgocdClient, { name, appNamespace }: AppRef): Promise<ResourceTree> {
  return client.get(appPath(name, 'resource-tree'), { appNamespace });
}

export interface ResourceSelector {
  kind: string;
  name: string;
  namespace?: string;
  group?: string;
}

/** Finds the one resource of an application that someone means. */
export async function findResource(
  client: ArgocdClient,
  app: AppRef,
  selector: ResourceSelector,
): Promise<ResourceNode> {
  const { nodes = [], orphanedNodes = [] } = await getTree(client, app);
  const matches = [...nodes, ...orphanedNodes].filter((node) => matchesSelector(node, selector));
  const [found, ...others] = matches;
  if (!found) {
    throw badRequest(
      `Application "${app.name}" has no ${selector.kind} "${selector.name}" in its cluster`,
      'List what it has with argocd_app_resources',
    );
  }
  if (others.length > 0) {
    throw badRequest(
      `Application "${app.name}" has more than one ${selector.kind} "${selector.name}"`,
      `Add the group and namespace. Found: ${JSON.stringify(matches.map(presentRef))}`,
    );
  }
  return found;
}

function matchesSelector(resource: ResourceRef, { kind, name, namespace, group }: ResourceSelector): boolean {
  return (
    resource.kind.toLowerCase() === kind.toLowerCase() &&
    resource.name === name &&
    (namespace === undefined || resource.namespace === namespace) &&
    (group === undefined || (resource.group ?? '') === group)
  );
}

/** How the endpoints for a single resource want it to be identified. */
export function resourceQuery({ appNamespace }: AppRef, resource: ResourceNode) {
  return {
    appNamespace,
    namespace: resource.namespace,
    resourceName: resource.name,
    version: resource.version ?? '',
    group: resource.group,
    kind: resource.kind,
  };
}

/** Whether nothing is happening, and the reported status takes the last operation into account. */
export function isSettled({ operation, status }: Application): boolean {
  if (operation !== undefined) return false;
  const last = status?.operationState;
  if (!last) return true;
  if (!last.finishedAt) return false;
  if (last.operation?.sync?.dryRun) return true;
  return !!status?.reconciledAt && Date.parse(status.reconciledAt) >= Date.parse(last.finishedAt);
}

/** Waits for an operation that was just requested, and describes how it went. */
export async function followOperation(
  { client, signal }: ToolContext<ArgocdClient>,
  app: AppRef,
  requested: Application,
  timeoutSeconds = 60,
) {
  const { latest, done } = await pollUntil(timeoutSeconds, signal, async () => {
    const latest = await getApp(client, app);
    // The server answers from a cache, which may not know about the operation yet.
    const isCurrent = (latest.metadata.generation ?? 0) >= (requested.metadata.generation ?? 0);
    return { latest, done: isCurrent && isSettled(latest) };
  });
  if (!done) {
    return {
      finished: false,
      name: app.name,
      hint: 'The operation is still going on. Follow it with argocd_app_wait',
      ...presentStatus(latest),
    };
  }
  const state = latest.status?.operationState;
  const { lastOperation: _, ...status } = presentStatus(latest);
  return {
    finished: true,
    succeeded: state?.phase === 'Succeeded',
    name: app.name,
    ...(state && { operation: presentOperation(state) }),
    results: (state?.syncResult?.resources ?? []).map((result) => ({
      ...presentRef(result),
      status: result.status || result.hookPhase,
      ...(result.message && { message: result.message }),
      ...(result.hookType && { hook: result.hookType }),
    })),
    application: status,
  };
}
