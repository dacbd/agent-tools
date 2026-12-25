import { toolCaller as callerFor } from '@agent-tools/core/testing';
import { createOpencodeClient, type OpencodeClient } from '@opencode-ai/sdk/v2/client';
import { type OpencodeToolsConfig, setupOpencodeTools } from '../src/index.js';

export function connect(baseUrl: string, password: string, directory?: string): OpencodeClient {
  const credentials = Buffer.from(`opencode:${password}`).toString('base64');
  return createOpencodeClient({ baseUrl, directory, headers: { Authorization: `Basic ${credentials}` } });
}

export function toolCaller(config: OpencodeToolsConfig) {
  return callerFor(setupOpencodeTools({ mode: 'destructive', advanced: true, ...config }));
}
