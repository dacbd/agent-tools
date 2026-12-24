import { badRequest } from '@agent-tools/core';
import { z } from 'zod';
import type { KubeClient } from './client.js';
import type { ApiResource, KubeObject } from './types.js';

const REVISION = 'deployment.kubernetes.io/revision';
const CHANGE_CAUSE = 'kubernetes.io/change-cause';

const ROLLOUT_KINDS = {
  deployment: 'Deployment',
  statefulset: 'StatefulSet',
  daemonset: 'DaemonSet',
} as const;

/** The workloads that roll out changes to their pods. */
export const rolloutType = z.enum(['deployment', 'statefulset', 'daemonset']);
type RolloutType = z.output<typeof rolloutType>;

export async function getRolloutWorkload(
  client: KubeClient,
  type: RolloutType,
  name: string,
  namespace: string | undefined,
): Promise<{ resource: ApiResource; workload: KubeObject }> {
  const resource = await client.resolveKind('apps/v1', ROLLOUT_KINDS[type]);
  return { resource, workload: await client.get(resource, name, namespace) };
}

export interface RolloutStatus {
  done: boolean;
  failed?: boolean;
  message: string;
}

/** Follows the rules of `kubectl rollout status`. */
export function rolloutStatus({ kind, metadata, spec, status = {} }: KubeObject): RolloutStatus {
  const waiting = (message: string) => ({ done: false, message });
  const complete = (message: string) => ({ done: true, message });

  if (kind !== 'Deployment' && spec.updateStrategy?.type === 'OnDelete') {
    return {
      done: true,
      failed: true,
      message:
        'The update strategy is OnDelete: pods only change when they are deleted, so there is no rollout to track',
    };
  }
  if ((metadata?.generation ?? 0) > (status.observedGeneration ?? 0)) {
    return waiting('Waiting for the controller to observe the latest change');
  }

  if (kind === 'DaemonSet') {
    const { desiredNumberScheduled: desired = 0, updatedNumberScheduled: updated = 0 } = status;
    const { numberAvailable: available = 0 } = status;
    if (updated < desired) return waiting(`${updated} of ${desired} pods have been updated`);
    if (available < desired) return waiting(`${available} of ${desired} updated pods are available`);
    return complete(`All ${desired} pods are updated and available`);
  }

  const desired: number = spec.replicas ?? 1;
  const { replicas = 0, updatedReplicas: updated = 0, readyReplicas: ready = 0 } = status;

  if (kind === 'StatefulSet') {
    const partition: number = spec.updateStrategy?.rollingUpdate?.partition ?? 0;
    if (ready < desired) return waiting(`${ready} of ${desired} pods are ready`);
    if (partition > 0) {
      const target = Math.max(desired - partition, 0);
      if (updated < target) return waiting(`${updated} of ${target} pods in the partition have been updated`);
      return complete(`Partitioned rollout complete: ${updated} pods have been updated`);
    }
    if (status.updateRevision !== status.currentRevision) {
      return waiting(`${updated} of ${desired} pods have been updated`);
    }
    return complete(`All ${desired} pods are updated and ready`);
  }

  const { availableReplicas: available = 0, conditions = [] } = status;
  const progressing = conditions.find(({ type }: { type: string }) => type === 'Progressing');
  if (progressing?.reason === 'ProgressDeadlineExceeded') {
    return {
      done: true,
      failed: true,
      message: progressing.message ?? 'The rollout exceeded its progress deadline',
    };
  }
  if (updated < desired) {
    const paused = spec.paused ? '. The rollout is paused' : '';
    return waiting(`${updated} of ${desired} replicas have been updated${paused}`);
  }
  if (replicas > updated) return waiting(`${replicas - updated} old replicas are waiting to terminate`);
  if (available < updated) return waiting(`${available} of ${updated} updated replicas are available`);
  return complete(`All ${desired} replicas are updated and available`);
}

export interface Revision {
  revision: number;
  created: string | undefined;
  changeCause: string | undefined;
  images: string[];
  /** The ReplicaSet or ControllerRevision that recorded this revision. */
  source: KubeObject;
}

/** The recorded revisions of a workload, newest first. The first one is current. */
export async function rolloutHistory(client: KubeClient, workload: KubeObject): Promise<Revision[]> {
  const isDeployment = workload.kind === 'Deployment';
  const resource = await client.resolveKind('apps/v1', isDeployment ? 'ReplicaSet' : 'ControllerRevision');
  const { items } = await client.listAll(resource, {
    namespace: workload.metadata?.namespace,
    labelSelector: formatSelector(workload.spec.selector),
    max: 5_000,
  });
  return items
    .filter(({ metadata }) =>
      metadata?.ownerReferences?.some(({ controller, uid }) => controller && uid === workload.metadata?.uid),
    )
    .map((source) => {
      const template = isDeployment ? source.spec.template : source.data?.spec?.template;
      return {
        revision: isDeployment ? Number(source.metadata?.annotations?.[REVISION] ?? 0) : source.revision,
        created: source.metadata?.creationTimestamp,
        changeCause: source.metadata?.annotations?.[CHANGE_CAUSE],
        images: containersOf(template?.spec).map(({ image }) => image),
        source,
      };
    })
    .sort((a, b) => b.revision - a.revision);
}

export function formatSelector(selector: {
  matchLabels?: Record<string, string>;
  matchExpressions?: { key: string; operator: string; values?: string[] }[];
}): string {
  const labels = Object.entries(selector.matchLabels ?? {}).map(([key, value]) => `${key}=${value}`);
  const expressions = (selector.matchExpressions ?? []).map(({ key, operator, values = [] }) => {
    if (operator === 'Exists') return key;
    if (operator === 'DoesNotExist') return `!${key}`;
    return `${key} ${operator === 'In' ? 'in' : 'notin'} (${values.join(',')})`;
  });
  return [...labels, ...expressions].join(',');
}

interface Container {
  name: string;
  image: string;
}

function containersOf(podSpec: KubeObject | undefined): Container[] {
  return podSpec?.containers ?? [];
}

const TEMPLATE_KINDS = {
  ...ROLLOUT_KINDS,
  cronjob: 'CronJob',
} as const;

/** The workloads whose pod template can be changed in place. */
export const templateType = z.enum(['deployment', 'statefulset', 'daemonset', 'cronjob']);

/**
 * Loads a workload for a change to some of its containers. `patchFor` turns
 * partial containers into a strategic merge patch.
 *
 * Containers are checked first because the patch merges by name: a typo would
 * add a second container instead of failing.
 */
export async function getPodTemplate(
  client: KubeClient,
  type: z.output<typeof templateType>,
  name: string,
  namespace: string | undefined,
) {
  const isCronJob = type === 'cronjob';
  const resource = await client.resolveKind(isCronJob ? 'batch/v1' : 'apps/v1', TEMPLATE_KINDS[type]);
  const workload = await client.get(resource, name, namespace);
  const template = isCronJob ? workload.spec.jobTemplate.spec.template : workload.spec.template;
  const containers = containersOf(template.spec);
  const initContainers: Container[] = template.spec.initContainers ?? [];

  return {
    resource,
    patchFor(changes: { name: string; [field: string]: unknown }[]) {
      const known = [...containers, ...initContainers].map((container) => container.name);
      const unknown = changes.find((change) => !known.includes(change.name));
      if (unknown) {
        throw badRequest(
          `${workload.kind} "${name}" has no container "${unknown.name}"`,
          `Its containers are: ${known.join(', ')}`,
        );
      }
      const changesTo = (group: Container[]) =>
        changes.filter((change) => group.some((container) => container.name === change.name));
      const [main, init] = [changesTo(containers), changesTo(initContainers)];
      const spec = {
        template: {
          spec: { ...(main.length && { containers: main }), ...(init.length && { initContainers: init }) },
        },
      };
      return { spec: isCronJob ? { jobTemplate: { spec } } : spec };
    },
  };
}
