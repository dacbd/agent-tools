import { toolCaller } from '@agent-tools/core/testing';
import { callApi } from '@agent-tools/test-cluster';
import { inject } from 'vitest';
import { type ArgocdToolsConfig, setupArgocdTools } from '../../src/index.js';

/** Tools with full access, unless configured otherwise. */
export function connect(config: Partial<ArgocdToolsConfig> = {}) {
  const connection = { url: inject('url'), token: inject('token') };
  return toolCaller(setupArgocdTools({ ...connection, mode: 'destructive', advanced: true, ...config }));
}

/** An application that deploys a directory of the test repository to a namespace of its own. */
export function application(name: string, path = 'web', spec: object = {}) {
  return {
    name,
    spec: {
      source: { repoURL: inject('repository'), path, targetRevision: 'main' },
      destination: { server: 'https://kubernetes.default.svc', namespace: name },
      // Deleting in the foreground needs a controller, which the test cluster does not have.
      syncPolicy: { syncOptions: ['CreateNamespace=true', 'PrunePropagationPolicy=background'] },
      ...spec,
    },
  };
}

/** Looks at the cluster directly, to check what the tools really did. */
// biome-ignore lint/suspicious/noExplicitAny: different kinds of objects
export async function kubernetes(path: string): Promise<any> {
  const { server, token } = inject('kubernetes');
  return callApi(server + path, 'GET', token).catch((error: Error) => {
    if (error.message.includes('"code":404')) return undefined;
    throw error;
  });
}

export const configMap = (namespace: string, name: string) =>
  kubernetes(`/api/v1/namespaces/${namespace}/configmaps/${name}`);
