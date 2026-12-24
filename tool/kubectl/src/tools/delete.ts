import { badRequest, pollUntil, ToolError, type ToolErrorDetails, toErrorDetails } from '@agent-tools/core';
import {
  defineTool,
  dryRun,
  fieldSelector,
  labelSelector,
  namespace,
  objectName,
  resourceType,
  ToolMode,
  z,
} from '../define.js';
import type { KubeObject } from '../types.js';

const mode = ToolMode.Destructive;

const gracePeriodSeconds = z
  .int()
  .min(0)
  .optional()
  .describe("Time pods get to shut down. Defaults to the pod's own setting; 0 kills immediately");

const propagationPolicy = z
  .enum(['Background', 'Foreground', 'Orphan'])
  .optional()
  .describe('What happens to objects this one owns. Defaults to "Background": they are deleted too');

function deleteOptions(input: { gracePeriodSeconds?: number; propagationPolicy?: string; dryRun?: boolean }) {
  return {
    gracePeriodSeconds: input.gracePeriodSeconds,
    propagationPolicy: input.propagationPolicy ?? 'Background',
    dryRun: input.dryRun ? ['All'] : undefined,
  };
}

/**
 * Deletion may return the object, marked for deletion. It only still exists if
 * its pods get time to shut down or finalizers have to be handled first.
 */
function deletionState({ metadata }: KubeObject) {
  const finalizers = metadata?.finalizers ?? [];
  const terminating = finalizers.length > 0 || (metadata?.deletionGracePeriodSeconds ?? 0) > 0;
  if (!metadata?.deletionTimestamp || !terminating) return { action: 'deleted' };
  return { action: 'terminating', ...(finalizers.length > 0 && { finalizers }) };
}

export const deleteOne = defineTool({
  mode,
  description:
    'Delete one object by name. This cannot be undone. Deleting a namespace deletes everything in it.',
  input: z.object({
    resource: resourceType,
    name: objectName,
    namespace,
    gracePeriodSeconds,
    propagationPolicy,
    dryRun,
  }),
  async run(input, { client }) {
    const resource = await client.resolve(input.resource);
    const response = await client.delete(resource, input, deleteOptions(input));
    return {
      ...deletionState(response),
      kind: resource.kind,
      name: input.name,
      ...(resource.namespaced && { namespace: input.namespace ?? client.defaultNamespace }),
      ...(input.dryRun && { dryRun: true }),
    };
  },
});

export const deleteCollection = defineTool({
  mode,
  advanced: true,
  description:
    'Delete every object of a type that matches a selector, in one namespace. This cannot be undone. Use dryRun first to see what matches.',
  input: z.object({
    resource: resourceType,
    namespace,
    labelSelector,
    fieldSelector,
    maxDeletions: z
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('Delete nothing if more objects than this match. Defaults to 20'),
    gracePeriodSeconds,
    propagationPolicy,
    dryRun,
  }),
  async run(input, { client, signal }) {
    if (!input.labelSelector?.trim() && !input.fieldSelector?.trim()) {
      throw badRequest('Either labelSelector or fieldSelector is required');
    }
    const max = input.maxDeletions ?? 20;
    const resource = await client.resolve(input.resource);
    const { items } = await client.listAll(resource, { ...input, max: max + 1 });
    if (items.length > max) {
      throw badRequest(
        `More than ${max} objects match, so nothing was deleted`,
        'Narrow the selector or raise maxDeletions',
      );
    }

    const deleted: unknown[] = [];
    const failed: { name: string; error: ToolErrorDetails }[] = [];
    for (const { metadata } of items) {
      const target = { name: metadata?.name ?? '', namespace: metadata?.namespace };
      try {
        const response = await client.delete(resource, target, {
          ...deleteOptions(input),
          // Never delete a replacement that took the name after it was listed.
          preconditions: { uid: metadata?.uid },
        });
        deleted.push({ ...target, ...deletionState(response) });
      } catch (error) {
        signal?.throwIfAborted();
        failed.push({ name: target.name, error: toErrorDetails(error) });
      }
    }
    return {
      kind: resource.kind,
      deleted,
      ...(failed.length > 0 && { failed }),
      ...(input.dryRun && { dryRun: true }),
    };
  },
});

export const drain = defineTool({
  mode,
  advanced: true,
  description:
    'Prepare a node for maintenance: cordon it, then evict its pods while respecting disruption budgets. Pods managed by a daemon set stay. If some pods need an explicit option to be evicted, nothing is changed and they are listed.',
  input: z.object({
    node: z.string().min(1).describe('Node name'),
    deleteEmptyDirData: z.boolean().optional().describe('Also evict pods whose emptyDir data will be lost'),
    force: z
      .boolean()
      .optional()
      .describe('Also evict pods without a controller, which nothing will recreate'),
    gracePeriodSeconds,
    timeoutSeconds: z
      .int()
      .min(0)
      .max(600)
      .optional()
      .describe('How long to wait for the pods to be gone. Defaults to 120'),
    dryRun,
  }),
  async run(input, { client, signal }) {
    const nodes = await client.resolveKind('v1', 'Node');
    const pods = await client.resolveKind('v1', 'Pod');
    const { metadata } = await client.get(nodes, input.node);
    const evictable = async () => {
      const { items } = await client.listAll(pods, {
        allNamespaces: true,
        fieldSelector: `spec.nodeName=${metadata?.name}`,
        max: 5_000,
      });
      return items.filter((pod) => !isMirrorPod(pod) && controllerOf(pod)?.kind !== 'DaemonSet');
    };

    const initial = await evictable();
    const blockers = initial.flatMap((pod) => {
      if (isFinished(pod)) return [];
      const reasons = [
        !controllerOf(pod) && !input.force && 'has no controller (needs force)',
        hasEmptyDir(pod) && !input.deleteEmptyDirData && 'uses emptyDir (needs deleteEmptyDirData)',
      ].filter(Boolean);
      return reasons.length > 0 ? [`${podKey(pod)} ${reasons.join(' and ')}`] : [];
    });
    if (blockers.length > 0) {
      throw new ToolError({
        reason: 'DrainBlocked',
        message: `Nothing was changed: ${blockers.join('; ')}`,
      });
    }
    if (input.dryRun) return { node: input.node, dryRun: true, wouldEvict: initial.map(podKey) };

    await client.patch(nodes, { name: input.node }, 'merge', { spec: { unschedulable: true } });

    // Only what was checked above. A pod that slipped in before the cordon is reported, not evicted.
    const targets = new Set(initial.map((pod) => pod.metadata?.uid));
    const evicted = new Set<string>();
    const { remaining, done } = await pollUntil(input.timeoutSeconds ?? 120, signal, async () => {
      const refused = new Map<string, string>();
      for (const pod of await evictable()) {
        const key = podKey(pod);
        if (pod.metadata?.deletionTimestamp) continue;
        if (!targets.has(pod.metadata?.uid)) {
          refused.set(key, 'Scheduled after the drain started');
          continue;
        }
        try {
          await client.json('POST', client.path(pods, { ...podTarget(pod), subresource: 'eviction' }), {
            body: {
              apiVersion: 'policy/v1',
              kind: 'Eviction',
              metadata: podTarget(pod),
              deleteOptions: {
                gracePeriodSeconds: input.gracePeriodSeconds,
                preconditions: { uid: pod.metadata?.uid },
              },
            },
          });
          evicted.add(key);
        } catch (error) {
          signal?.throwIfAborted();
          const { code, message } = toErrorDetails(error);
          // 429 means a disruption budget does not allow it yet, which can change.
          if (code !== 404) refused.set(key, message);
        }
      }
      const left = await evictable();
      return {
        done: left.length === 0,
        remaining: left.map((pod) => ({
          pod: podKey(pod),
          reason: refused.get(podKey(pod)) ?? 'Still shutting down',
        })),
      };
    });
    return {
      node: input.node,
      cordoned: true,
      drained: done,
      evicted: [...evicted],
      ...(remaining.length > 0 && { remaining }),
    };
  },
});

function podTarget({ metadata }: KubeObject) {
  return { name: metadata?.name ?? '', namespace: metadata?.namespace };
}

function podKey({ metadata }: KubeObject): string {
  return `${metadata?.namespace}/${metadata?.name}`;
}

function controllerOf({ metadata }: KubeObject) {
  return metadata?.ownerReferences?.find(({ controller }) => controller);
}

/** Static pods, which the kubelet runs from disk and the API cannot evict. */
function isMirrorPod({ metadata }: KubeObject): boolean {
  return 'kubernetes.io/config.mirror' in (metadata?.annotations ?? {});
}

function isFinished({ status }: KubeObject): boolean {
  return status?.phase === 'Succeeded' || status?.phase === 'Failed';
}

function hasEmptyDir({ spec }: KubeObject): boolean {
  return (spec.volumes ?? []).some((volume: KubeObject) => volume.emptyDir);
}
