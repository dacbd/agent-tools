import { badRequest, diffValues, segment } from '@agent-tools/core';
import { findResource, getApp, resourceQuery } from '../application.js';
import { appPath } from '../client.js';
import { app, appset, defineTool, labels, resource, spec, ToolMode, z } from '../define.js';
import { ignoredFields, presentApp, presentObject, presentProject } from '../present.js';
import type { Application, ApplicationSource, ApplicationSpec, Manifest, SyncPolicy } from '../types.js';

const mode = ToolMode.Create;

const upsert = z
  .boolean()
  .optional()
  .describe('Replace it if it already exists. Otherwise that is an error, unless they are the same');

const patch = z
  .union([spec, z.array(spec)])
  .describe('A partial object, or for type "json" a list of JSON Patch operations');

export const appCreate = defineTool({
  mode,
  description:
    'Create an application. It is only deployed right away if its sync policy is automated; otherwise use argocd_app_sync.',
  input: z.object({
    ...app,
    labels,
    annotations: labels,
    spec: z
      .looseObject({
        project: z.string().min(1).optional().describe('Defaults to "default"'),
        source: z
          .looseObject({
            repoURL: z.string().min(1),
            path: z.string().optional().describe('Directory in a Git repository'),
            chart: z.string().optional().describe('Chart name in a Helm repository, instead of path'),
            targetRevision: z.string().optional().describe('Branch, tag, commit or chart version'),
          })
          .optional()
          .describe('Can also have "helm", "kustomize" or "directory". Use "sources" for more than one'),
        destination: z
          .object({
            server: z
              .string()
              .optional()
              .describe('Cluster address. Argo CD\'s own cluster is "https://kubernetes.default.svc"'),
            name: z.string().optional().describe('Cluster name, instead of server'),
            namespace: z.string().optional(),
          })
          .describe('Where to deploy to'),
        syncPolicy: z
          .looseObject({
            automated: z
              .looseObject({ prune: z.boolean().optional(), selfHeal: z.boolean().optional() })
              .optional()
              .describe('Deploy changes in the source without being asked'),
            syncOptions: z.array(z.string()).optional().describe('e.g. ["CreateNamespace=true"]'),
          })
          .optional(),
      })
      .describe("The application's spec, as in an Application manifest"),
    upsert,
  }),
  async run(input, { client }) {
    const application = {
      metadata: {
        name: input.name,
        namespace: input.appNamespace,
        labels: input.labels,
        annotations: input.annotations,
      },
      spec: { ...input.spec, project: input.spec.project ?? 'default' },
    };
    const created = await client.request<Application>('POST', '/api/v1/applications', {
      query: { upsert: input.upsert },
      body: application,
    });
    return {
      action: input.upsert ? 'created or replaced' : 'created',
      ...ignoredFields(application.spec, created.spec),
      application: presentApp(created),
    };
  },
});

export const appSet = defineTool({
  mode,
  description:
    'Change what an application deploys or how it is synced. Only the given settings change. With automated syncing the new version is deployed right away, otherwise use argocd_app_sync.',
  input: z.object({
    ...app,
    sourcePosition: z
      .int()
      .min(1)
      .optional()
      .describe('For applications with several sources: which one to change, counting from 1'),
    revision: z.string().min(1).optional().describe('Branch, tag, commit or chart version to follow'),
    path: z.string().min(1).optional().describe('Directory in the Git repository'),
    helmParameters: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]).nullable())
      .optional()
      .describe('Helm parameters to add or change, like `helm --set`. Use null to remove one'),
    helmValueFiles: z.array(z.string()).optional().describe('Replaces the list of value files'),
    kustomizeImages: z
      .array(z.string().min(1))
      .optional()
      .describe('Image overrides to add or change, e.g. "example/api:v2" or "api=example/api:v2"'),
    autoSync: z
      .union([
        z.literal(false),
        z.object({ prune: z.boolean().optional(), selfHeal: z.boolean().optional() }),
      ])
      .optional()
      .describe(
        'false turns automated syncing off, an object turns it on or changes it. prune deletes resources that are removed from the source; selfHeal reverts changes made in the cluster',
      ),
  }),
  async run(input, { client }) {
    const { spec } = await getApp(client, input);
    const operations: object[] = [];
    const set = (path: string, before: unknown, after: unknown) => {
      if (before === undefined) operations.push({ op: 'add', path, value: after });
      // The test fails if someone has changed the same setting in the meantime.
      else operations.push({ op: 'test', path, value: before }, { op: 'replace', path, value: after });
    };

    const { path, source } = selectSource(spec, input.sourcePosition);
    const newSource = changeSource(source, input);
    const changes = diffValues(source, newSource, path);
    if (changes.length > 0) set(`/${path.join('/')}`, source, newSource);

    if (input.autoSync !== undefined) {
      const newPolicy = changeAutoSync(spec.syncPolicy, input.autoSync);
      const policyChanges = diffValues(spec.syncPolicy ?? {}, newPolicy, ['spec', 'syncPolicy']);
      if (policyChanges.length > 0) set('/spec/syncPolicy', spec.syncPolicy, newPolicy);
      changes.push(...policyChanges);
    }

    if (operations.length === 0) return { action: 'unchanged', name: input.name };
    await client.request('PATCH', appPath(input.name), {
      body: { patch: JSON.stringify(operations), patchType: 'json', appNamespace: input.appNamespace },
    });
    return { action: 'updated', name: input.name, changes };
  },
});

function selectSource(spec: ApplicationSpec, position: number | undefined) {
  if (!spec.sources) {
    if (!spec.source) throw badRequest('This application has no source that can be changed');
    return { path: ['spec', 'source'], source: spec.source };
  }
  const source = spec.sources[(position ?? 0) - 1];
  if (!source) {
    throw badRequest(
      'This application has several sources',
      `Set sourcePosition, from 1 to ${spec.sources.length}`,
    );
  }
  return { path: ['spec', 'sources', String((position ?? 0) - 1)], source };
}

function changeSource(
  source: ApplicationSource,
  input: {
    revision?: string;
    path?: string;
    helmParameters?: Record<string, string | number | boolean | null>;
    helmValueFiles?: string[];
    kustomizeImages?: string[];
  },
): ApplicationSource {
  const changed = structuredClone(source);
  if (input.revision) changed.targetRevision = input.revision;
  if (input.path) changed.path = input.path;
  if (input.helmValueFiles) changed.helm = { ...changed.helm, valueFiles: input.helmValueFiles };
  if (input.helmParameters) {
    const parameters = new Map((changed.helm?.parameters ?? []).map((each) => [each.name, each]));
    for (const [name, value] of Object.entries(input.helmParameters)) {
      if (value === null) parameters.delete(name);
      else parameters.set(name, { ...parameters.get(name), name, value: String(value) });
    }
    changed.helm = { ...changed.helm, parameters: [...parameters.values()] };
  }
  if (input.kustomizeImages) {
    const images = new Map((changed.kustomize?.images ?? []).map((image) => [imageName(image), image]));
    for (const image of input.kustomizeImages) images.set(imageName(image), image);
    changed.kustomize = { ...changed.kustomize, images: [...images.values()] };
  }
  return changed;
}

/** The image an override applies to: "api" for "api=example/api:v2", "example/api" for "example/api:v2". */
export function imageName(override: string): string {
  const [name = '', replacement] = override.split('=');
  return replacement === undefined ? name.replace(/(@.*|:[^/:]*)$/, '') : name;
}

function changeAutoSync(
  policy: SyncPolicy = {},
  autoSync: false | { prune?: boolean; selfHeal?: boolean },
): SyncPolicy {
  const { automated, ...rest } = policy;
  if (!autoSync) return rest;
  const { enabled: _, ...current } = automated ?? {};
  return { ...rest, automated: { ...current, ...autoSync } };
}

export const appPatch = defineTool({
  mode,
  advanced: true,
  description:
    'Change any part of an application: its spec, labels, annotations or finalizers. Prefer argocd_app_set for what it can change.',
  input: z.object({
    ...app,
    type: z
      .enum(['merge', 'json'])
      .optional()
      .describe('"merge" (default) replaces lists entirely. "json" takes a list of JSON Patch operations'),
    patch,
  }),
  async run(input, { client }) {
    checkPatch(input);
    const before = await getApp(client, input);
    const after = await client.request<Application>('PATCH', appPath(input.name), {
      body: {
        patch: JSON.stringify(input.patch),
        patchType: input.type ?? 'merge',
        appNamespace: input.appNamespace,
      },
    });
    const changes = diffValues(patchable(before), patchable(after));
    return { action: changes.length > 0 ? 'updated' : 'unchanged', name: input.name, changes };
  },
});

function checkPatch({ type, patch }: { type?: string; patch: unknown }): void {
  if ((type === 'json') !== Array.isArray(patch)) {
    throw badRequest('patch must be a list for type "json" and an object for the other types');
  }
}

function patchable({ metadata, spec }: Application) {
  const { labels, annotations, finalizers } = metadata as unknown as Record<string, unknown>;
  return { metadata: { labels, annotations, finalizers }, spec };
}

const PATCH_TYPES = {
  merge: 'application/merge-patch+json',
  strategic: 'application/strategic-merge-patch+json',
  json: 'application/json-patch+json',
};

export const appPatchResource = defineTool({
  mode,
  advanced: true,
  description:
    'Change a resource of an application directly in the cluster. The source does not change, so the next sync, or self-healing, may revert this.',
  input: z.object({
    ...app,
    resource,
    type: z
      .enum(['merge', 'strategic', 'json'])
      .optional()
      .describe(
        '"merge" (default) replaces lists entirely. "strategic" merges lists such as containers by name, but does not work on custom resources. "json" takes a list of JSON Patch operations',
      ),
    patch,
  }),
  async run(input, { client }) {
    checkPatch(input);
    const target = await findResource(client, input, input.resource);
    const { manifest } = await client.request<{ manifest: string }>('POST', appPath(input.name, 'resource'), {
      query: { ...resourceQuery(input, target), patchType: PATCH_TYPES[input.type ?? 'merge'] },
      // The API takes the patch as a string.
      body: JSON.stringify(input.patch),
    });
    return { action: 'patched', object: presentObject(JSON.parse(manifest)) };
  },
});

const appsetInput = {
  ...appset,
  spec: spec.describe("The ApplicationSet's spec with its generators and template, as in a manifest"),
};

export const appsetCreate = defineTool({
  mode,
  advanced: true,
  description:
    'Create an ApplicationSet, which creates applications from a template. Preview them with argocd_appset_generate first. When replacing one, applications it no longer generates are deleted.',
  input: z.object({ ...appsetInput, labels, annotations: labels, upsert }),
  async run({ name, appsetNamespace, upsert, ...input }, { client }) {
    const { spec, ...metadata } = input;
    const created = await client.request<Manifest>('POST', '/api/v1/applicationsets', {
      query: { upsert },
      body: { metadata: { name, namespace: appsetNamespace, ...metadata }, spec },
    });
    return {
      action: upsert ? 'created or replaced' : 'created',
      name,
      ...ignoredFields(spec, created.spec),
    };
  },
});

export const appsetGenerate = defineTool({
  mode,
  advanced: true,
  description: 'Show which applications an ApplicationSet would create, without creating anything.',
  input: z.object(appsetInput),
  async run({ name, appsetNamespace, spec }, { client }) {
    const { applications } = await client.request<{ applications?: Application[] }>(
      'POST',
      '/api/v1/applicationsets/generate',
      { body: { applicationSet: { metadata: { name, namespace: appsetNamespace }, spec } } },
    );
    return {
      applications: (applications ?? []).map(({ metadata, spec }) => ({
        name: metadata.name,
        ...(metadata.labels && { labels: metadata.labels }),
        spec,
      })),
    };
  },
});

const projectSpec = spec.describe(
  'Fields of an AppProject spec, such as sourceRepos, destinations, clusterResourceWhitelist, roles and syncWindows',
);

export const projCreate = defineTool({
  mode,
  advanced: true,
  description:
    'Create a project, which restricts what its applications may deploy and where to. Nothing is allowed that is not listed.',
  input: z.object({ name: z.string().min(1), spec: projectSpec, upsert }),
  async run({ name, spec, upsert }, { client }) {
    const created = await client.request<Manifest>('POST', '/api/v1/projects', {
      body: { project: { metadata: { name }, spec }, upsert },
    });
    return {
      action: upsert ? 'created or replaced' : 'created',
      ...ignoredFields(spec, created.spec),
      project: presentProject(created),
    };
  },
});

export const projUpdate = defineTool({
  mode,
  advanced: true,
  description:
    'Change fields of a project. Each given field is replaced entirely, so lists have to be complete; null removes a field. The other fields stay the same.',
  input: z.object({ name: z.string().min(1), spec: projectSpec }),
  async run({ name, spec }, { client }) {
    const path = `/api/v1/projects/${segment('project name', name)}`;
    const project = await client.get<Manifest>(path);
    const changed = Object.fromEntries(
      Object.entries({ ...project.spec, ...withIssuedTokens(spec, project) }).filter(
        ([, value]) => value !== null,
      ),
    );
    const updated = await client.request<Manifest>('PUT', path, {
      // Includes the version that was read, so that nobody else's changes are lost.
      body: { project: { ...project, spec: changed } },
    });
    return {
      action: 'updated',
      name,
      ...ignoredFields(changed, updated.spec),
      changes: diffValues(presentProject(project).spec, presentProject(updated).spec),
    };
  },
});

interface Role {
  name: string;
  jwtTokens?: unknown;
}

/** Keeps the tokens of roles valid. The agent does not get to see them, so it cannot include them. */
function withIssuedTokens(spec: Record<string, unknown>, project: Manifest) {
  if (!Array.isArray(spec.roles)) return spec;
  const issued = new Map((project.spec.roles ?? []).map((role: Role) => [role.name, role.jwtTokens]));
  return {
    ...spec,
    roles: spec.roles.map((role: Role) => ({ ...role, jwtTokens: issued.get(role.name) })),
  };
}

export const repoAdd = defineTool({
  mode,
  advanced: true,
  description:
    'Connect a repository that needs no credentials, or for which Argo CD already has a credential template.',
  input: z.object({
    repoURL: z.string().min(1),
    type: z.enum(['git', 'helm', 'oci']).optional().describe('Defaults to "git"'),
    name: z.string().min(1).optional().describe('Required for a Helm repository'),
    project: z.string().min(1).optional().describe('Let only this project use it'),
  }),
  async run({ repoURL, type = 'git', name, project }, { client }) {
    await client.request('POST', '/api/v1/repositories', { body: { repo: repoURL, type, name, project } });
    return { action: 'added', repoURL };
  },
});
