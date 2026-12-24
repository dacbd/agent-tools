export interface ObjectMeta {
  name?: string;
  generateName?: string;
  namespace?: string;
  uid?: string;
  resourceVersion?: string;
  generation?: number;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  deletionGracePeriodSeconds?: number;
  finalizers?: string[];
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  ownerReferences?: { kind: string; name: string; uid?: string; controller?: boolean }[];
  managedFields?: unknown;
}

/** A Kubernetes object as the API server sent it. */
export interface KubeObject {
  apiVersion?: string;
  kind?: string;
  metadata?: ObjectMeta;
  // Objects can be of any kind, including custom resources with unknown schemas.
  // biome-ignore lint/suspicious/noExplicitAny: see above
  [field: string]: any;
}

export interface KubeList {
  metadata?: { continue?: string; remainingItemCount?: number };
  items?: KubeObject[];
}

/** A resource type, as reported by API discovery. */
export interface ApiResource {
  group: string;
  version: string;
  groupVersion: string;
  kind: string;
  plural: string;
  singular: string;
  shortNames: string[];
  namespaced: boolean;
  verbs: string[];
}
