/** The parts of Argo CD's API types that the tools read. */

export interface ObjectMeta {
  name: string;
  namespace?: string;
  uid?: string;
  generation?: number;
  resourceVersion?: string;
  creationTimestamp?: string;
  deletionTimestamp?: string;
  labels?: Record<string, string>;
  annotations?: Record<string, string>;
  managedFields?: unknown;
}

export interface ApplicationSource {
  repoURL: string;
  path?: string;
  chart?: string;
  targetRevision?: string;
  ref?: string;
  name?: string;
  helm?: {
    parameters?: HelmParameter[];
    valueFiles?: string[];
    values?: string;
    valuesObject?: Record<string, unknown>;
    [field: string]: unknown;
  };
  kustomize?: { images?: string[]; [field: string]: unknown };
  [field: string]: unknown;
}

export interface HelmParameter {
  name: string;
  value: string;
  forceString?: boolean;
}

export interface SyncPolicy {
  automated?: { prune?: boolean; selfHeal?: boolean; enabled?: boolean; [field: string]: unknown };
  syncOptions?: string[];
  [field: string]: unknown;
}

export interface ApplicationSpec {
  project: string;
  source?: ApplicationSource;
  sources?: ApplicationSource[];
  destination: { server?: string; name?: string; namespace?: string };
  syncPolicy?: SyncPolicy;
  [field: string]: unknown;
}

export interface Health {
  status?: string;
  message?: string;
}

export interface Application {
  metadata: ObjectMeta;
  spec: ApplicationSpec;
  /** An operation that was requested, until it has finished. */
  operation?: unknown;
  status?: {
    sync?: { status?: string; revision?: string; revisions?: string[] };
    health?: Health;
    conditions?: { type: string; message: string; lastTransitionTime?: string }[];
    resources?: ResourceStatus[];
    history?: Deployment[];
    operationState?: OperationState;
    reconciledAt?: string;
    summary?: { images?: string[]; externalURLs?: string[] };
  };
}

export interface ResourceRef {
  group?: string;
  version?: string;
  kind: string;
  namespace?: string;
  name: string;
}

export interface ResourceStatus extends ResourceRef {
  status?: string;
  health?: Health;
  hook?: boolean;
  requiresPruning?: boolean;
}

export interface ResourceNode extends ResourceRef {
  uid?: string;
  parentRefs?: ResourceRef[];
  info?: { name: string; value: string }[];
  images?: string[];
  health?: Health;
  createdAt?: string;
}

export interface ResourceTree {
  nodes?: ResourceNode[];
  /** Resources in the application's namespaces that no application manages. */
  orphanedNodes?: ResourceNode[];
}

export interface Deployment {
  id: number;
  revision?: string;
  revisions?: string[];
  deployedAt: string;
  source?: ApplicationSource;
  sources?: ApplicationSource[];
  initiatedBy?: Initiator;
}

export interface Initiator {
  username?: string;
  automated?: boolean;
}

export interface OperationState {
  phase: string;
  message?: string;
  startedAt: string;
  finishedAt?: string;
  retryCount?: number;
  operation?: { initiatedBy?: Initiator; sync?: { dryRun?: boolean; prune?: boolean } };
  syncResult?: {
    revision?: string;
    revisions?: string[];
    resources?: (ResourceRef & {
      status?: string;
      message?: string;
      hookType?: string;
      hookPhase?: string;
    })[];
  };
}

/** One resource as it is, and as it should be. The states are JSON; "null" when there is none. */
export interface ResourceDiff extends ResourceRef {
  targetState?: string;
  normalizedLiveState?: string;
  predictedLiveState?: string;
  modified?: boolean;
  hook?: boolean;
}

export interface Manifest {
  metadata: ObjectMeta;
  // biome-ignore lint/suspicious/noExplicitAny: these are passed on to the agent, not interpreted
  spec: Record<string, any>;
  // biome-ignore lint/suspicious/noExplicitAny: as above
  status?: Record<string, any>;
}
