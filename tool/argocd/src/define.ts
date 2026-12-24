import { ToolMode, toolDefiner } from '@agent-tools/core';
import { z } from 'zod';
import type { ArgocdClient } from './client.js';

export const defineTool = toolDefiner<ArgocdClient>();

const text = z.string().min(1);

/** Identifies an application. */
export const app = {
  name: text.describe('Application name'),
  appNamespace: text
    .optional()
    .describe('Namespace of the application itself, only if it is not the one Argo CD runs in'),
};

/** Identifies an ApplicationSet. */
export const appset = {
  name: text.describe('ApplicationSet name'),
  appsetNamespace: text
    .optional()
    .describe('Namespace of the ApplicationSet itself, only if it is not the one Argo CD runs in'),
};

/** Identifies one resource of an application. */
export const resource = z
  .object({
    kind: text.describe('e.g. "Deployment"'),
    name: text,
    namespace: text.optional(),
    group: z.string().optional().describe('API group, e.g. "apps"'),
  })
  .describe(
    'A resource of the application, as listed by argocd_app_resources. Group and namespace are only needed when kind and name match more than one',
  );

export const labels = z.record(z.string(), z.string()).optional();

/** A specification that is passed on as it is. */
export const spec = z.record(z.string(), z.unknown());

export const operationTimeout = z
  .int()
  .min(0)
  .max(600)
  .optional()
  .describe('How long to wait for the operation to finish. Defaults to 60');

export { ToolMode, z };
