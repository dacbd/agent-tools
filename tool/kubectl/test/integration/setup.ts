import { startControlPlane } from '@agent-tools/test-cluster';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    server: string;
    token: string;
  }
}

export default async function setup(project: TestProject) {
  const controlPlane = await startControlPlane();
  project.provide('server', controlPlane.server);
  project.provide('token', controlPlane.token);
  return controlPlane.stop;
}
