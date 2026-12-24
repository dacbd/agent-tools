import { badRequest, pollUntil } from '@agent-tools/core';
import { defineTool, dryRun, namespace, objectName, resourceType, ToolMode, z } from '../define.js';
import { reference, written } from '../present.js';
import { getRolloutWorkload, rolloutHistory, rolloutStatus, rolloutType } from '../workload.js';

const mode = ToolMode.Operate;

const target = { resource: rolloutType, name: objectName, namespace };

export const status = defineTool({
  mode: ToolMode.ReadOnly,
  description:
    'Check whether the latest change to a workload has finished rolling out. Set timeoutSeconds to wait for it.',
  input: z.object({
    ...target,
    timeoutSeconds: z
      .int()
      .min(0)
      .max(600)
      .optional()
      .describe('How long to wait for the rollout to finish. Defaults to 0: check once'),
  }),
  run: (input, { client, signal }) =>
    pollUntil(input.timeoutSeconds ?? 0, signal, async () => {
      const { workload } = await getRolloutWorkload(client, input.resource, input.name, input.namespace);
      return rolloutStatus(workload);
    }),
});

export const history = defineTool({
  mode: ToolMode.ReadOnly,
  advanced: true,
  description: 'List the recorded revisions of a workload, newest first. The first one is current.',
  input: z.object(target),
  async run(input, { client }) {
    const { workload } = await getRolloutWorkload(client, input.resource, input.name, input.namespace);
    const revisions = await rolloutHistory(client, workload);
    return { revisions: revisions.map(({ source: _, ...revision }) => revision) };
  },
});

export const restart = defineTool({
  mode,
  description:
    'Restart the pods of a workload, a few at a time, following its update strategy. Nothing else about it changes.',
  input: z.object({ ...target, dryRun }),
  async run(input, { client }) {
    const { resource, workload } = await getRolloutWorkload(
      client,
      input.resource,
      input.name,
      input.namespace,
    );
    if (workload.spec.paused)
      throw badRequest(`Deployment "${input.name}" is paused`, 'Resume its rollout first');
    const annotations = { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() };
    const patch = { spec: { template: { metadata: { annotations } } } };
    const updated = await client.patch(resource, input, 'merge', patch, input);
    return written('restarted', updated, resource, input.dryRun);
  },
});

export const undo = defineTool({
  mode,
  description: 'Roll a workload back to its previous revision, or to a specific one.',
  input: z.object({
    ...target,
    toRevision: z.int().min(1).optional().describe('Defaults to the revision before the current one'),
    dryRun,
  }),
  async run(input, { client }) {
    const { resource, workload } = await getRolloutWorkload(
      client,
      input.resource,
      input.name,
      input.namespace,
    );
    if (workload.spec.paused)
      throw badRequest(`Deployment "${input.name}" is paused`, 'Resume its rollout first');

    const revisions = await rolloutHistory(client, workload);
    const [current, previous] = revisions;
    const chosen = input.toRevision
      ? revisions.find(({ revision }) => revision === input.toRevision)
      : previous;
    if (!chosen) {
      throw badRequest(
        input.toRevision ? `Revision ${input.toRevision} does not exist` : 'There is no previous revision',
        `Existing revisions: ${revisions.map(({ revision }) => revision).join(', ') || 'none'}`,
      );
    }
    if (chosen === current) throw badRequest(`Revision ${chosen.revision} is already current`);

    let updated: Awaited<ReturnType<typeof client.patch>>;
    if (workload.kind === 'Deployment') {
      const template = structuredClone(chosen.source.spec.template);
      // Added by the controller to tell ReplicaSets apart; not part of the template.
      delete template.metadata?.labels?.['pod-template-hash'];
      const patch = [{ op: 'replace', path: '/spec/template', value: template }];
      updated = await client.patch(resource, input, 'jsonPatch', patch, input);
    } else {
      // A ControllerRevision stores the patch that restores it.
      updated = await client.patch(resource, input, 'strategic', chosen.source.data, input);
    }
    return { ...written('rolled back', updated, resource, input.dryRun), toRevision: chosen.revision };
  },
});

export const scale = defineTool({
  mode,
  description: 'Set the number of replicas of a deployment, statefulset, replicaset or other scalable type.',
  input: z.object({
    resource: resourceType,
    name: objectName,
    namespace,
    replicas: z.int().min(0),
    dryRun,
  }),
  async run(input, { client }) {
    const resource = await client.resolve(input.resource);
    const path = client.path(resource, { ...input, subresource: 'scale' });
    const before = await client.json('GET', path);
    const patch = { spec: { replicas: input.replicas } };
    const after = await client.patch(resource, input, 'merge', patch, {
      dryRun: input.dryRun,
      subresource: 'scale',
    });
    return {
      action: 'scaled',
      ...reference(after, resource),
      previousReplicas: before.spec.replicas ?? 0,
      replicas: after.spec.replicas ?? 0,
      ...(input.dryRun && { dryRun: true }),
    };
  },
});

function pauseTool(paused: boolean) {
  return defineTool({
    mode,
    advanced: true,
    description: paused
      ? 'Pause a deployment, so that changes to it do not roll out until it is resumed.'
      : 'Resume a paused deployment, rolling out any changes made in the meantime.',
    input: z.object({ name: objectName, namespace, dryRun }),
    async run(input, { client }) {
      const resource = await client.resolveKind('apps/v1', 'Deployment');
      const updated = await client.patch(resource, input, 'merge', { spec: { paused } }, input);
      return written(paused ? 'paused' : 'resumed', updated, resource, input.dryRun);
    },
  });
}

export const pause = pauseTool(true);
export const resume = pauseTool(false);

function cordonTool(unschedulable: boolean) {
  return defineTool({
    mode,
    advanced: true,
    description: unschedulable
      ? 'Stop new pods from being scheduled on a node. Pods already running there are not affected.'
      : 'Allow pods to be scheduled on a node again.',
    input: z.object({ node: z.string().min(1).describe('Node name'), dryRun }),
    async run(input, { client }) {
      const resource = await client.resolveKind('v1', 'Node');
      const patch = { spec: { unschedulable } };
      const updated = await client.patch(resource, { name: input.node }, 'merge', patch, input);
      return written(unschedulable ? 'cordoned' : 'uncordoned', updated, resource, input.dryRun);
    },
  });
}

export const cordon = cordonTool(true);
export const uncordon = cordonTool(false);
