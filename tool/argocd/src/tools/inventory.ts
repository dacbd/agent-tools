import { segment } from '@agent-tools/core';
import { repoPath } from '../client.js';
import { appset, defineTool, ToolMode, z } from '../define.js';
import { presentObject, presentProject } from '../present.js';
import type { Manifest } from '../types.js';

/** Everything about Argo CD other than applications. */
const options = { mode: ToolMode.ReadOnly, advanced: true } as const;

type List<T> = { items?: T[] | null };

export const appsetList = defineTool({
  ...options,
  description: 'List ApplicationSets, which generate applications from a template.',
  input: z.object({
    project: z.string().min(1).optional(),
    labelSelector: z.string().min(1).optional(),
    appsetNamespace: appset.appsetNamespace.describe('Only ApplicationSets in this namespace'),
  }),
  async run(input, { client }) {
    const { items } = await client.get<List<Manifest>>('/api/v1/applicationsets', {
      projects: input.project,
      selector: input.labelSelector,
      appsetNamespace: input.appsetNamespace,
    });
    return {
      applicationSets: (items ?? []).map(({ metadata, spec, status }) => ({
        name: metadata.name,
        namespace: metadata.namespace,
        project: spec.template?.spec?.project,
        generators: (spec.generators ?? []).map((generator: object) => Object.keys(generator)[0]),
        applicationCount: status?.resourcesCount ?? status?.resources?.length ?? 0,
        ...(status?.health?.status && { health: status.health.status }),
        errors: (status?.conditions ?? [])
          .filter(({ type, status }: Condition) => type === 'ErrorOccurred' && status === 'True')
          .map(({ message }: Condition) => message),
      })),
    };
  },
});

interface Condition {
  type: string;
  status: string;
  message: string;
}

export const appsetGet = defineTool({
  ...options,
  description: 'Show one ApplicationSet, including the applications it has generated.',
  input: z.object(appset),
  async run({ name, appsetNamespace }, { client }) {
    const path = `/api/v1/applicationsets/${segment('ApplicationSet name', name)}`;
    return presentObject(await client.get<Manifest>(path, { appsetNamespace }));
  },
});

export const projList = defineTool({
  ...options,
  description: 'List projects, which restrict what applications may deploy and where to.',
  input: z.object({}),
  async run(_, { client }) {
    const { items } = await client.get<List<Manifest>>('/api/v1/projects');
    return {
      projects: (items ?? []).map(({ metadata, spec }) => ({
        name: metadata.name,
        ...(spec.description && { description: spec.description }),
        sourceRepos: spec.sourceRepos ?? [],
        destinations: spec.destinations ?? [],
      })),
    };
  },
});

export const projGet = defineTool({
  ...options,
  description: 'Show one project with all of its restrictions, roles and sync windows.',
  input: z.object({ name: z.string().min(1) }),
  async run({ name }, { client }) {
    return presentProject(await client.get<Manifest>(`/api/v1/projects/${segment('project name', name)}`));
  },
});

interface ConnectionState {
  status?: string;
  message?: string;
}

interface Repository {
  repo: string;
  type?: string;
  name?: string;
  project?: string;
  connectionState?: ConnectionState;
}

export const repoList = defineTool({
  ...options,
  description: 'List the repositories Argo CD is connected to, and whether it can reach them.',
  input: z.object({}),
  async run(_, { client }) {
    const { items } = await client.get<List<Repository>>('/api/v1/repositories');
    return {
      // Chosen one by one: the other fields are about credentials.
      repositories: (items ?? []).map(({ repo, type, name, project, connectionState }) => ({
        repoURL: repo,
        type: type || 'git',
        ...(name && { name }),
        ...(project && { project }),
        ...presentConnection(connectionState),
      })),
    };
  },
});

function presentConnection({ status, message }: ConnectionState = {}) {
  return { connection: status, ...(status !== 'Successful' && message && { connectionMessage: message }) };
}

const repository = {
  repoURL: z.string().min(1).describe('Repository URL, as in argocd_repo_list'),
  project: z.string().min(1).optional().describe('For a repository that belongs to a project'),
};

export const repoRefs = defineTool({
  ...options,
  description: 'List the branches and tags of a Git repository.',
  input: z.object(repository),
  async run({ repoURL, project }, { client }) {
    const { branches, tags } = await client.get<{ branches?: string[]; tags?: string[] }>(
      repoPath(repoURL, 'refs'),
      { appProject: project },
    );
    return { branches: branches ?? [], tags: tags ?? [] };
  },
});

export const repoCharts = defineTool({
  ...options,
  description: 'List the charts in a Helm repository with their latest versions.',
  input: z.object({
    ...repository,
    chart: z.string().min(1).optional().describe('Only this chart, with up to 100 versions instead of 5'),
  }),
  async run({ repoURL, project, chart }, { client }) {
    const { items } = await client.get<List<{ name: string; versions?: string[] }>>(
      repoPath(repoURL, 'helmcharts'),
      { appProject: project },
    );
    return {
      charts: (items ?? [])
        .filter(({ name }) => !chart || name === chart)
        .map(({ name, versions = [] }) => ({
          name,
          versionCount: versions.length,
          versions: versions.slice(0, chart ? 100 : 5),
        })),
    };
  },
});

interface Cluster {
  server: string;
  name: string;
  namespaces?: string[];
  project?: string;
  labels?: Record<string, string>;
  info?: { connectionState?: ConnectionState; serverVersion?: string; applicationsCount?: number };
}

export const clusterList = defineTool({
  ...options,
  description: 'List the clusters Argo CD deploys to, and whether it can reach them.',
  input: z.object({}),
  async run(_, { client }) {
    const { items } = await client.get<List<Cluster>>('/api/v1/clusters');
    return {
      // Chosen one by one: a cluster's configuration is mostly about credentials.
      clusters: (items ?? []).map(({ name, server, namespaces, project, labels, info = {} }) => ({
        name,
        server,
        ...(namespaces?.length && { namespaces }),
        ...(project && { project }),
        ...(labels && { labels }),
        kubernetesVersion: info.serverVersion,
        applicationCount: info.applicationsCount ?? 0,
        ...presentConnection(info.connectionState),
      })),
    };
  },
});

export const canI = defineTool({
  ...options,
  description: "Check whether Argo CD's access rules permit this account to do something.",
  input: z.object({
    // Permission for a resource action, such as a restart, cannot be asked for: the
    // server understands "action/apps/Deployment/restart" as something else and says no.
    action: z.enum(['get', 'create', 'update', 'delete', 'sync', 'rollback', 'override', 'invoke']),
    resource: z.enum([
      'applications',
      'applicationsets',
      'projects',
      'repositories',
      'clusters',
      'logs',
      'accounts',
      'certificates',
      'gpgkeys',
      'exec',
      'extensions',
    ]),
    object: z
      .string()
      .min(1)
      .optional()
      .describe(
        'What to do it to: "project/name" for applications, applicationsets and logs, otherwise a name or URL. Defaults to everything',
      ),
  }),
  async run({ action, resource, object }, { client }) {
    const inProject = ['applications', 'applicationsets', 'logs', 'exec'].includes(resource);
    const parts = [resource, action, object ?? (inProject ? '*/*' : '*')].map(encodeURIComponent);
    const { value } = await client.get<{ value: string }>(`/api/v1/account/can-i/${parts.join('/')}`);
    return { allowed: value === 'yes' };
  },
});

export const whoami = defineTool({
  ...options,
  description: 'Show which account and groups these credentials belong to.',
  input: z.object({}),
  async run(_, { client }) {
    const { loggedIn, username, groups } = await client.get<{
      loggedIn?: boolean;
      username?: string;
      groups?: string[];
    }>('/api/v1/session/userinfo');
    return { loggedIn: loggedIn ?? false, username, groups: groups ?? [] };
  },
});

export const version = defineTool({
  ...options,
  description: 'Show the version of the Argo CD server.',
  input: z.object({}),
  async run(_, { client }) {
    const { Version, HelmVersion, KustomizeVersion } =
      await client.get<Record<string, string>>('/api/version');
    return { argocd: Version, helm: HelmVersion, kustomize: KustomizeVersion };
  },
});
