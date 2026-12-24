import type { ToolDefinition } from '@agent-tools/core';
import type { KubeClient } from '../client.js';
import * as remove from './delete.js';
import * as read from './read.js';
import * as rollout from './rollout.js';
import * as write from './write.js';

/** Every tool by the name an agent sees. */
export const definitions = {
  kubectl_get: read.get,
  kubectl_describe: read.describe,
  kubectl_logs: read.logs,
  kubectl_events: read.events,
  kubectl_top: read.top,
  kubectl_wait: read.wait,
  kubectl_explain: read.explain,
  kubectl_api_resources: read.apiResources,
  kubectl_version: read.version,
  kubectl_auth_can_i: read.authCanI,
  kubectl_auth_whoami: read.authWhoami,
  kubectl_rollout_status: rollout.status,
  kubectl_rollout_history: rollout.history,

  kubectl_rollout_restart: rollout.restart,
  kubectl_rollout_undo: rollout.undo,
  kubectl_rollout_pause: rollout.pause,
  kubectl_rollout_resume: rollout.resume,
  kubectl_scale: rollout.scale,
  kubectl_cordon: rollout.cordon,
  kubectl_uncordon: rollout.uncordon,

  kubectl_create: write.create,
  kubectl_apply: write.apply,
  kubectl_diff: write.diff,
  kubectl_replace: write.replace,
  kubectl_patch: write.patch,
  kubectl_set_image: write.setImage,
  kubectl_set_env: write.setEnv,
  kubectl_set_resources: write.setResources,
  kubectl_label: write.label,
  kubectl_annotate: write.annotate,
  kubectl_taint: write.taint,
  kubectl_run: write.run,
  kubectl_expose: write.expose,
  kubectl_autoscale: write.autoscale,
  kubectl_create_job: write.createJob,
  kubectl_certificate: write.certificate,

  kubectl_delete: remove.deleteOne,
  kubectl_delete_collection: remove.deleteCollection,
  kubectl_drain: remove.drain,
} satisfies Record<string, ToolDefinition<KubeClient>>;

export type KubectlToolName = keyof typeof definitions;
