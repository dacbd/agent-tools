import { ToolMode, toolDefiner } from '@agent-tools/core';
import { z } from 'zod';
import type { OpencodeApi } from './client.js';

export const defineTool = toolDefiner<OpencodeApi>();

export const directory = z
  .string()
  .min(1)
  .describe('Absolute path of the project on the server, e.g. from opencode_project_list');

export const sessionID = z.string().startsWith('ses_').describe('ID of the session');

export const file = z.string().min(1).optional().describe('Only this file, by the path shown in the result');

export { ToolMode, z };
