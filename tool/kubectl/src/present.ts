import type { ApiResource, KubeObject } from './types.js';

const LAST_APPLIED = 'kubectl.kubernetes.io/last-applied-configuration';

/**
 * Prepares an object for the agent: drops bookkeeping that only costs tokens,
 * and hides Secret values.
 */
export function presentObject(object: KubeObject, resource: ApiResource): KubeObject {
  const { apiVersion, kind, metadata, ...rest } = object;
  const { managedFields: _, ...keptMetadata } = metadata ?? {};
  if (keptMetadata.annotations && LAST_APPLIED in keptMetadata.annotations) {
    // For a Secret, this annotation is a second copy of the values.
    const { [LAST_APPLIED]: __, ...annotations } = keptMetadata.annotations;
    keptMetadata.annotations = annotations;
  }
  return {
    // Items in a list arrive without these two.
    apiVersion: apiVersion ?? resource.groupVersion,
    kind: kind ?? resource.kind,
    metadata: keptMetadata,
    ...(isSecret(resource) ? redactSecret(rest) : rest),
  };
}

export function isSecret(resource: ApiResource): boolean {
  return resource.group === '' && resource.kind === 'Secret';
}

function redactSecret(fields: KubeObject): KubeObject {
  const redacted = { ...fields };
  for (const field of ['data', 'stringData']) {
    if (!redacted[field]) continue;
    redacted[field] = Object.fromEntries(
      Object.entries(redacted[field]).map(([key, value]) => [
        key,
        redactValue(value, field === 'data' ? 'base64' : 'utf8'),
      ]),
    );
  }
  return redacted;
}

/**
 * Not valid base64, on purpose: if an agent writes a redacted Secret back, the
 * API server rejects it instead of storing the placeholder.
 */
export function redactValue(value: unknown, encoding: 'base64' | 'utf8' = 'base64'): string {
  const bytes = typeof value === 'string' ? Buffer.from(value, encoding).length : 0;
  return `[REDACTED: ${bytes} bytes]`;
}

/** Identifies an object that was written, without repeating all of it. */
export function reference(object: KubeObject, resource: ApiResource) {
  const { name, namespace, resourceVersion } = object.metadata ?? {};
  return {
    apiVersion: resource.groupVersion,
    kind: resource.kind,
    name,
    ...(namespace && { namespace }),
    ...(resourceVersion && { resourceVersion }),
  };
}

/** The outcome of a write. A dry run includes the object it would have produced. */
export function written(
  action: string,
  object: KubeObject,
  resource: ApiResource,
  dryRun: boolean | undefined,
) {
  return {
    action,
    ...reference(object, resource),
    ...(dryRun && { dryRun: true, object: presentObject(object, resource) }),
  };
}

interface TableResponse extends KubeObject {
  kind: 'Table';
  columnDefinitions: { name: string; priority: number }[];
  rows: { cells: unknown[]; object?: KubeObject }[];
}

/** Turns the API server's printer table into one record per object. */
export function presentTable(response: KubeObject, wide: boolean): Record<string, unknown>[] {
  if (response.kind !== 'Table') {
    // Some aggregated APIs cannot print tables.
    const items: KubeObject[] = response.items ?? [response];
    return items.map(({ metadata }) => ({
      ...(metadata?.namespace && { namespace: metadata.namespace }),
      name: metadata?.name,
      created: metadata?.creationTimestamp,
    }));
  }
  const table = response as TableResponse;
  return (table.rows ?? []).map(({ cells, object }) => {
    const row: Record<string, unknown> = {};
    if (object?.metadata?.namespace) row.namespace = object.metadata.namespace;
    table.columnDefinitions.forEach((column, index) => {
      if (wide || column.priority === 0) row[columnKey(column.name)] = cells[index];
    });
    return row;
  });
}

/** "Last Schedule" -> "lastSchedule", "CLUSTER-IP" -> "clusterIp" */
function columnKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+(.)?/g, (_, next?: string) => next?.toUpperCase() ?? '');
}
