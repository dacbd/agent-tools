import type { KubeClient } from './client.js';
import type { KubeObject } from './types.js';

const MAX_SCANNED = 2_000;

export interface EventQuery {
  namespace?: string;
  allNamespaces?: boolean;
  kind?: string;
  name?: string;
  type?: string;
  limit: number;
}

/** The most recent events matching a query, newest last. */
export async function findEvents(client: KubeClient, query: EventQuery) {
  const fields = {
    'involvedObject.kind': query.kind,
    'involvedObject.name': query.name,
    type: query.type,
  };
  const { items, complete } = await client.listAll(await client.resolveKind('v1', 'Event'), {
    namespace: query.namespace,
    allNamespaces: query.allNamespaces,
    fieldSelector: Object.entries(fields)
      .filter(([, value]) => value !== undefined)
      .map(([field, value]) => `${field}=${value}`)
      .join(','),
    max: MAX_SCANNED,
  });
  // The API returns events in key order, so sorting has to happen here.
  const events = items
    .map((event) => ({ event, time: lastSeen(event) }))
    .sort((a, b) => Date.parse(a.time ?? '') - Date.parse(b.time ?? '') || 0)
    .slice(-query.limit)
    .map(({ event, time }) => ({
      lastSeen: time,
      type: event.type,
      reason: event.reason,
      object: `${event.involvedObject?.kind}/${event.involvedObject?.name}`,
      ...(query.allNamespaces && { namespace: event.metadata?.namespace }),
      count: event.series?.count ?? event.count ?? 1,
      message: event.message,
    }));
  return { events, ...(!complete && { incomplete: `Only the first ${MAX_SCANNED} events were searched` }) };
}

function lastSeen(event: KubeObject): string | undefined {
  return (
    event.series?.lastObservedTime ??
    event.lastTimestamp ??
    event.eventTime ??
    event.metadata?.creationTimestamp
  );
}
