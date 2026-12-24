import { toolCaller as callerFor } from '@agent-tools/core/testing';
import { KubeConfig, KubernetesObjectApi } from '@kubernetes/client-node';
import { type KubectlToolsConfig, setupKubectlTools } from '../src/index.js';

export function connect(server: string, token: string, namespace = 'default'): KubernetesObjectApi {
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromOptions({
    clusters: [{ name: 'test', server, skipTLSVerify: true }],
    users: [{ name: 'test', token }],
    contexts: [{ name: 'test', cluster: 'test', user: 'test', namespace }],
    currentContext: 'test',
  });
  return KubernetesObjectApi.makeApiClient(kubeConfig);
}

export function toolCaller(config: KubectlToolsConfig) {
  return callerFor(setupKubectlTools(config));
}
