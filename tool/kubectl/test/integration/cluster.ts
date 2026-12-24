import { inject } from 'vitest';
import type { KubectlToolsConfig } from '../../src/index.js';
import { connect, toolCaller } from '../helpers.js';

/** Tools with full access, defaulting to a namespace of their own. */
export async function setupNamespace(name: string, config: Partial<KubectlToolsConfig> = {}) {
  const client = connect(inject('server'), inject('token'), name);
  const admin = toolCaller({ client, mode: 'destructive', advanced: true });
  await admin.ok('kubectl_create', {
    manifest: { apiVersion: 'v1', kind: 'Namespace', metadata: { name } },
  });
  return { ...toolCaller({ client, mode: 'destructive', advanced: true, ...config }), client };
}

export function podTemplate(image: string) {
  return {
    metadata: { labels: { app: 'web' } },
    spec: {
      initContainers: [{ name: 'migrate', image: 'migrate:1' }],
      containers: [
        { name: 'web', image, env: [{ name: 'LEVEL', value: 'info' }] },
        { name: 'proxy', image: 'proxy:1' },
      ],
    },
  };
}

export function workload(kind: 'Deployment' | 'StatefulSet' | 'DaemonSet', name: string, image = 'web:1') {
  return {
    apiVersion: 'apps/v1',
    kind,
    metadata: { name },
    spec: {
      ...(kind !== 'DaemonSet' && { replicas: 2 }),
      ...(kind === 'StatefulSet' && { serviceName: name }),
      selector: { matchLabels: { app: 'web' } },
      template: podTemplate(image),
    },
  };
}

export function pod(name: string, fields: { metadata?: object; spec?: object } = {}) {
  return {
    apiVersion: 'v1',
    kind: 'Pod',
    metadata: { name, ...fields.metadata },
    spec: { containers: [{ name: 'main', image: 'main:1' }], ...fields.spec },
  };
}
