import { diffValues } from '@agent-tools/core';
import type {
  Application,
  ApplicationSource,
  Health,
  Manifest,
  ObjectMeta,
  OperationState,
  ResourceRef,
} from './types.js';

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/** Drops bookkeeping that only costs tokens. */
export function presentObject<T extends { metadata?: Partial<ObjectMeta> }>(object: T): T {
  if (!object.metadata) return object;
  const { managedFields: _, ...metadata } = object.metadata;
  if (metadata.annotations && LAST_APPLIED in metadata.annotations) {
    const { [LAST_APPLIED]: __, ...annotations } = metadata.annotations;
    metadata.annotations = annotations;
  }
  return { ...object, metadata };
}

/** Leaves out the record of tokens that were issued for a project's roles. */
export function presentProject({ status: _, ...project }: Manifest): Manifest {
  const { roles, ...spec } = project.spec;
  return presentObject({
    ...project,
    spec: {
      ...spec,
      ...(roles && { roles: roles.map(({ jwtTokens: _, ...role }: Record<string, unknown>) => role) }),
    },
  });
}

/** What someone wants to know about an application at a glance. */
export function presentApp({ metadata, spec, status = {}, operation }: Application) {
  const resources = (status.resources ?? []).filter(({ hook }) => !hook);
  const attention = resources.filter(
    ({ status, health }) => status === 'OutOfSync' || (health?.status && health.status !== 'Healthy'),
  );
  return {
    name: metadata.name,
    namespace: metadata.namespace,
    project: spec.project,
    ...(spec.sources ? { sources: spec.sources } : { source: spec.source }),
    destination: spec.destination,
    autoSync: presentAutoSync(spec.syncPolicy),
    ...presentStatus({ metadata, spec, status, operation }),
    resourceCount: resources.length,
    ...(attention.length > 0 && {
      resourcesNeedingAttention: attention.slice(0, 50).map((resource) => ({
        ...presentRef(resource),
        sync: resource.status,
        ...presentHealth(resource.health),
        ...(resource.requiresPruning && { requiresPruning: true }),
      })),
    }),
    ...(status.summary?.images && { images: status.summary.images }),
    ...(status.summary?.externalURLs && { urls: status.summary.externalURLs }),
  };
}

function presentAutoSync(policy: Application['spec']['syncPolicy']) {
  const automated = policy?.automated;
  if (!automated || automated.enabled === false) return false;
  return { prune: automated.prune ?? false, selfHeal: automated.selfHeal ?? false };
}

export function presentStatus({ metadata, status = {}, operation }: Application) {
  const { sync, conditions, operationState } = status;
  return {
    sync: sync?.status || 'Unknown',
    ...presentRevision(sync ?? {}),
    ...presentHealth(status.health, 'Unknown'),
    ...(conditions?.length && {
      conditions: conditions.map(({ type, message }) => ({ type, message })),
    }),
    ...(operation !== undefined && { operationInProgress: true }),
    ...(operationState && { lastOperation: presentOperation(operationState) }),
    ...(metadata.deletionTimestamp && { deletingSince: metadata.deletionTimestamp }),
  };
}

function presentHealth(health: Health | undefined, missing?: string) {
  return {
    health: health?.status || missing,
    ...(health?.message && { healthMessage: health.message }),
  };
}

/** An operation without its results per resource. */
export function presentOperation({ phase, message, startedAt, finishedAt, ...state }: OperationState) {
  const { initiatedBy, sync } = state.operation ?? {};
  return {
    phase,
    message,
    ...presentRevision(state.syncResult ?? {}),
    ...(sync?.dryRun && { dryRun: true }),
    ...(sync?.prune && { prune: true }),
    startedAt,
    finishedAt,
    ...(state.retryCount && { retryCount: state.retryCount }),
    initiatedBy: initiatedBy?.username || (initiatedBy?.automated ? 'automated sync' : undefined),
  };
}

export function presentRevision({ revision, revisions }: { revision?: string; revisions?: string[] }) {
  return revisions?.length ? { revisions } : { revision: revision || undefined };
}

/** What a source points at, without how it is configured. */
export function presentSource({ repoURL, path, chart, ref, targetRevision }: ApplicationSource) {
  return { repoURL, path, chart, ref, targetRevision };
}

export function presentRef({ group, kind, namespace, name }: ResourceRef) {
  return { ...(group && { group }), kind, ...(namespace && { namespace }), name };
}

/**
 * Lists the fields that were sent but not kept. Argo CD accepts fields it does
 * not know and drops them without a word, which hides typing errors.
 */
export function ignoredFields(sent: unknown, stored: unknown) {
  const ignored = diffValues(sent, stored)
    // Leaving out a field that has no effect is normal.
    .filter((change) => !('to' in change) && !isEmpty(change.from))
    .map(({ path }) => path);
  return ignored.length > 0 && { ignoredFields: ignored };
}

function isEmpty(value: unknown): boolean {
  if (typeof value === 'object' && value !== null) return Object.values(value).every(isEmpty);
  return !value;
}
