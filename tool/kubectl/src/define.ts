import { ToolMode, toolDefiner } from '@agent-tools/core';
import { z } from 'zod';
import type { KubeClient } from './client.js';

export const defineTool = toolDefiner<KubeClient>();

export const resourceType = z
  .string()
  .min(1)
  .describe(
    'Resource type: plural, singular, kind or short name, e.g. "pods", "deploy", "certificates.cert-manager.io"',
  );

export const objectName = z.string().min(1).describe('Name of the object');

export const namespace = z
  .string()
  .min(1)
  .optional()
  .describe("Namespace. Defaults to the client's configured namespace; ignored for cluster-scoped types");

export const labelSelector = z
  .string()
  .min(1)
  .optional()
  .describe('Label selector, e.g. "app=web,tier!=cache"');

export const fieldSelector = z
  .string()
  .min(1)
  .optional()
  .describe('Field selector, e.g. "status.phase=Running"');

export const dryRun = z
  .boolean()
  .optional()
  .describe('Validate on the server and return the result without saving anything');

export { ToolMode, z };
