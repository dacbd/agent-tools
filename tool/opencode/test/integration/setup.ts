import type { TestProject } from 'vitest/node';
import { startServer } from './server.js';

declare module 'vitest' {
  export interface ProvidedContext {
    url: string;
    password: string;
    projects: string;
  }
}

export default async function setup(project: TestProject) {
  const server = await startServer();
  project.provide('url', server.url);
  project.provide('password', server.password);
  project.provide('projects', server.projects);
  return server.stop;
}
