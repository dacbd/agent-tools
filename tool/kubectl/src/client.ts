import { badRequest, segment, ToolError } from '@agent-tools/core';
import type { HttpMethod, KubernetesObjectApi } from '@kubernetes/client-node';
import type { ApiResource, KubeList, KubeObject } from './types.js';

const REQUEST_TIMEOUT_MS = 30_000;

/** Recorded in `managedFields` as the owner of fields these tools set. */
export const FIELD_MANAGER = 'agent-tools-kubectl';

const CONTENT_TYPE = {
  json: 'application/json',
  merge: 'application/merge-patch+json',
  strategic: 'application/strategic-merge-patch+json',
  jsonPatch: 'application/json-patch+json',
  apply: 'application/apply-patch+yaml',
} as const;

export type PatchType = Exclude<keyof typeof CONTENT_TYPE, 'json'>;

type QueryValue = string | number | boolean | undefined;

export interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  contentType?: string;
  accept?: string;
}

export interface WriteOptions {
  dryRun?: boolean;
  force?: boolean;
  subresource?: string;
}

/**
 * The Kubernetes calls the tools are built from.
 *
 * Requests go through the transport, credentials and middleware of the client
 * the caller passed in, but bodies stay as plain JSON. The typed serializer in
 * `KubernetesObjectApi` drops fields it does not know, which would hide them
 * from the agent on read and silently lose them on write.
 */
export class KubeClient {
  readonly #api: KubernetesObjectApi;
  readonly #groupVersions: Map<string, Promise<ApiResource[]>>;
  readonly #signal: AbortSignal | undefined;

  constructor(
    api: KubernetesObjectApi,
    signal?: AbortSignal,
    groupVersions: Map<string, Promise<ApiResource[]>> = new Map(),
  ) {
    this.#api = api;
    this.#signal = signal;
    this.#groupVersions = groupVersions;
  }

  /** The same client, with every request tied to `signal`. */
  withSignal(signal: AbortSignal | undefined): this {
    return new KubeClient(this.#api, signal, this.#groupVersions) as this;
  }

  get defaultNamespace(): string {
    return this.#api['defaultNamespace'];
  }

  async request(method: `${HttpMethod}`, path: string, options: RequestOptions = {}) {
    const config = this.#api['configuration'];
    let context = config.baseServer.makeRequestContext(path, method);

    context.setHeaderParam('Accept', options.accept ?? 'application/json');
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) context.setQueryParam(key, String(value));
    }
    if (options.body !== undefined) {
      context.setHeaderParam('Content-Type', options.contentType ?? CONTENT_TYPE.json);
      context.setBody(JSON.stringify(options.body));
    }
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    context.setSignal(this.#signal ? AbortSignal.any([this.#signal, timeout]) : timeout);

    await config.authMethods.BearerToken?.applySecurityAuthentication(context);
    await config.authMethods.default?.applySecurityAuthentication(context);
    for (const middleware of config.middleware) {
      context = await middleware.pre(context).toPromise();
    }
    let response = await config.httpApi.send(context).toPromise();
    for (const middleware of config.middleware) {
      response = await middleware.post(response).toPromise();
    }

    const text = await response.body.text();
    if (response.httpStatusCode < 200 || response.httpStatusCode > 299) {
      throw errorFromResponse(response.httpStatusCode, text);
    }
    return { status: response.httpStatusCode, text };
  }

  async json<T = KubeObject>(method: `${HttpMethod}`, path: string, options?: RequestOptions): Promise<T> {
    const { text } = await this.request(method, path, options);
    return JSON.parse(text) as T;
  }

  get(resource: ApiResource, name: string, namespace?: string): Promise<KubeObject> {
    return this.json('GET', this.path(resource, { name, namespace }));
  }

  async getOrUndefined(
    resource: ApiResource,
    name: string,
    namespace?: string,
  ): Promise<KubeObject | undefined> {
    try {
      return await this.get(resource, name, namespace);
    } catch (error) {
      if (error instanceof ToolError && error.details.code === 404) return undefined;
      throw error;
    }
  }

  /** Lists every match, following pagination up to `max` items. */
  async listAll(
    resource: ApiResource,
    options: {
      namespace?: string;
      allNamespaces?: boolean;
      labelSelector?: string;
      fieldSelector?: string;
      max: number;
    },
  ): Promise<{ items: KubeObject[]; complete: boolean }> {
    const items: KubeObject[] = [];
    const path = this.path(resource, options);
    let token: string | undefined;
    do {
      const page: KubeList = await this.json('GET', path, {
        query: {
          labelSelector: options.labelSelector,
          fieldSelector: options.fieldSelector,
          limit: Math.min(500, options.max - items.length),
          continue: token,
        },
      });
      items.push(...(page.items ?? []));
      token = page.metadata?.continue || undefined;
    } while (token && items.length < options.max);
    return { items: items.slice(0, options.max), complete: !token };
  }

  create(resource: ApiResource, object: KubeObject, options: WriteOptions = {}): Promise<KubeObject> {
    const namespace = object.metadata?.namespace;
    return this.json('POST', this.path(resource, { namespace }), {
      query: writeQuery(options),
      body: object,
    });
  }

  replace(resource: ApiResource, object: KubeObject, options: WriteOptions = {}): Promise<KubeObject> {
    const { name, namespace } = object.metadata ?? {};
    const { subresource } = options;
    return this.json('PUT', this.path(resource, { name: name ?? '', namespace, subresource }), {
      query: writeQuery(options),
      body: object,
    });
  }

  patch(
    resource: ApiResource,
    target: { name: string; namespace?: string },
    type: PatchType,
    patch: unknown,
    options: WriteOptions = {},
  ): Promise<KubeObject> {
    const { subresource } = options;
    return this.json('PATCH', this.path(resource, { ...target, subresource }), {
      query: writeQuery(options),
      body: patch,
      contentType: CONTENT_TYPE[type],
    });
  }

  delete(
    resource: ApiResource,
    target: { name: string; namespace?: string },
    options: Record<string, unknown>,
  ): Promise<KubeObject> {
    return this.json('DELETE', this.path(resource, target), {
      body: { apiVersion: 'v1', kind: 'DeleteOptions', ...options },
    });
  }

  path(
    resource: ApiResource,
    target: { name?: string; namespace?: string; allNamespaces?: boolean; subresource?: string } = {},
  ): string {
    const parts = [groupVersionPath(resource.groupVersion)];
    if (resource.namespaced && !target.allNamespaces) {
      parts.push('namespaces', segment('namespace', target.namespace ?? this.defaultNamespace));
    }
    parts.push(resource.plural);
    if (target.name !== undefined) parts.push(segment('name', target.name));
    if (target.subresource) parts.push(target.subresource);
    return parts.join('/');
  }

  /**
   * Finds the resource for what someone would type after `kubectl get`: a
   * plural, singular, kind or short name, optionally qualified as
   * `name.group` or `name.version.group`.
   */
  async resolve(input: string): Promise<ApiResource> {
    const [name = '', ...qualifier] = input.trim().toLowerCase().split('.');
    const matches = (resource: ApiResource) =>
      [resource.plural, resource.singular, resource.kind.toLowerCase(), ...resource.shortNames].includes(
        name,
      ) && qualifierMatches(resource, qualifier.join('.'));

    // Most lookups are for core resources, which only take one request.
    const core = (await this.resourcesIn('v1')).find(matches);
    const found = core ?? (await this.allResources()).find(matches);
    if (found) return found;

    // The type may have been installed after discovery was cached.
    this.#groupVersions.clear();
    const refreshed = (await this.allResources()).find(matches);
    if (refreshed) return refreshed;
    throw new ToolError({
      reason: 'UnknownResourceType',
      message: `The server doesn't have a resource type "${input}"`,
    });
  }

  /** Finds the resource for a manifest's `apiVersion` and `kind`. */
  async resolveKind(apiVersion: string, kind: string): Promise<ApiResource> {
    const find = async () => (await this.resourcesIn(apiVersion)).find((r) => r.kind === kind);
    let found = await find();
    if (!found) {
      this.#groupVersions.delete(apiVersion);
      found = await find();
    }
    if (found) return found;
    throw new ToolError({
      reason: 'UnknownResourceType',
      message: `The server doesn't have kind "${kind}" in apiVersion "${apiVersion}"`,
    });
  }

  /** Every resource type, core first, then groups in the server's order of preference. */
  async allResources(): Promise<ApiResource[]> {
    const { groups } = await this.json<ApiGroupList>('GET', '/apis');
    const groupVersions = groups.flatMap((group) => {
      const preferred = group.preferredVersion?.groupVersion;
      const all = group.versions.map((version) => version.groupVersion);
      return preferred ? [preferred, ...all.filter((version) => version !== preferred)] : all;
    });
    // An aggregated API that is down must not take the rest of discovery with it.
    const settled = await Promise.allSettled(
      ['v1', ...groupVersions].map((groupVersion) => this.resourcesIn(groupVersion)),
    );
    this.#signal?.throwIfAborted();
    return settled.flatMap((result) => (result.status === 'fulfilled' ? result.value : []));
  }

  resourcesIn(groupVersion: string): Promise<ApiResource[]> {
    const cached = this.#groupVersions.get(groupVersion);
    if (cached) return cached;
    // The cache outlives this call, so the request must not be tied to its signal.
    const pending = this.withSignal(undefined).#discover(groupVersion);
    this.#groupVersions.set(groupVersion, pending);
    pending.catch(() => {
      if (this.#groupVersions.get(groupVersion) === pending) this.#groupVersions.delete(groupVersion);
    });
    return pending;
  }

  async #discover(groupVersion: string): Promise<ApiResource[]> {
    const { resources } = await this.json<ApiResourceList>('GET', groupVersionPath(groupVersion));
    const [version = '', group = ''] = groupVersion.split('/').reverse();
    return resources
      .filter((resource) => !resource.name.includes('/'))
      .map((resource) => ({
        group,
        version,
        groupVersion,
        kind: resource.kind,
        plural: resource.name,
        singular: resource.singularName || resource.kind.toLowerCase(),
        shortNames: resource.shortNames ?? [],
        namespaced: resource.namespaced,
        verbs: resource.verbs,
      }));
  }
}

interface ApiGroupList {
  groups: {
    name: string;
    versions: { groupVersion: string }[];
    preferredVersion?: { groupVersion: string };
  }[];
}

interface ApiResourceList {
  resources: {
    name: string;
    singularName?: string;
    kind: string;
    namespaced: boolean;
    verbs: string[];
    shortNames?: string[];
  }[];
}

function writeQuery({ dryRun, force }: WriteOptions): Record<string, QueryValue> {
  return {
    fieldManager: FIELD_MANAGER,
    fieldValidation: 'Strict',
    dryRun: dryRun ? 'All' : undefined,
    force: force || undefined,
  };
}

function qualifierMatches(resource: ApiResource, qualifier: string): boolean {
  return (
    qualifier === '' ||
    qualifier === resource.group ||
    qualifier === `${resource.version}.${resource.group}` ||
    (resource.group === '' && qualifier === resource.version)
  );
}

export function groupVersionPath(groupVersion: string): string {
  const parts = groupVersion.split('/').map((part) => segment('apiVersion', part));
  if (parts.length > 2) throw badRequest(`Invalid apiVersion "${groupVersion}"`);
  return `/${parts.length === 2 ? 'apis' : 'api'}/${parts.join('/')}`;
}

/** Turns an API server error response into a `ToolError`. */
function errorFromResponse(code: number, body: string): ToolError {
  let status: { reason?: string; message?: string } = {};
  try {
    status = JSON.parse(body) ?? {};
  } catch {
    // Proxies in front of the API server may answer with plain text or HTML.
  }
  return new ToolError({
    code,
    reason: status.reason || `HTTP${code}`,
    message: status.message || body.trim().slice(0, 500) || `The API server returned HTTP ${code}`,
  });
}
