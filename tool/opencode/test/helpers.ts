import { toolCaller as callerFor } from '@agent-tools/core/testing';
import { OpenCode, type OpenCodeClient } from '@opencode/client';
import { type OpencodeToolsConfig, setupOpencodeTools } from '../src/index.js';

export function connect(baseUrl: string, password: string): OpenCodeClient {
  const credentials = Buffer.from(`opencode:${password}`).toString('base64');
  return OpenCode.make({ baseUrl, headers: { Authorization: `Basic ${credentials}` } });
}

export function toolCaller(config: OpencodeToolsConfig) {
  return callerFor(setupOpencodeTools({ mode: 'destructive', advanced: true, ...config }));
}
