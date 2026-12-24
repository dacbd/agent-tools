import type { ToolDefinition } from '@agent-tools/core';
import type { ArgocdClient } from '../client.js';
import * as app from './app.js';
import * as inventory from './inventory.js';
import * as operate from './operate.js';
import * as remove from './remove.js';
import * as write from './write.js';

/** Every tool by the name an agent sees. */
export const definitions = {
  argocd_app_list: app.list,
  argocd_app_get: app.get,
  argocd_app_resources: app.resources,
  argocd_app_diff: app.diff,
  argocd_app_history: app.history,
  argocd_app_logs: app.logs,
  argocd_app_events: app.events,
  argocd_app_wait: app.wait,
  argocd_app_get_resource: app.getResource,
  argocd_app_manifests: app.manifests,
  argocd_app_revision: app.revision,
  argocd_app_actions: app.actions,
  argocd_app_sync_windows: app.syncWindows,
  argocd_appset_list: inventory.appsetList,
  argocd_appset_get: inventory.appsetGet,
  argocd_proj_list: inventory.projList,
  argocd_proj_get: inventory.projGet,
  argocd_repo_list: inventory.repoList,
  argocd_repo_refs: inventory.repoRefs,
  argocd_repo_charts: inventory.repoCharts,
  argocd_cluster_list: inventory.clusterList,
  argocd_can_i: inventory.canI,
  argocd_whoami: inventory.whoami,
  argocd_version: inventory.version,

  argocd_app_sync: operate.sync,
  argocd_app_rollback: operate.rollback,
  argocd_app_restart: operate.restart,
  argocd_app_refresh: operate.refresh,
  argocd_app_terminate: operate.terminate,
  argocd_app_run_action: operate.runAction,

  argocd_app_create: write.appCreate,
  argocd_app_set: write.appSet,
  argocd_app_patch: write.appPatch,
  argocd_app_patch_resource: write.appPatchResource,
  argocd_appset_create: write.appsetCreate,
  argocd_appset_generate: write.appsetGenerate,
  argocd_proj_create: write.projCreate,
  argocd_proj_update: write.projUpdate,
  argocd_repo_add: write.repoAdd,

  argocd_app_delete: remove.appDelete,
  argocd_app_prune: operate.prune,
  argocd_app_sync_force: operate.syncForce,
  argocd_app_delete_resource: remove.appDeleteResource,
  argocd_appset_delete: remove.appsetDelete,
  argocd_proj_delete: remove.projDelete,
  argocd_repo_delete: remove.repoDelete,
} satisfies Record<string, ToolDefinition<ArgocdClient>>;

export type ArgocdToolName = keyof typeof definitions;
