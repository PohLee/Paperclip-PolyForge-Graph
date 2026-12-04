import { projectWorkflowOutput } from './workflow-contracts.mjs';
import { runValidationDigest } from './engine.mjs';

export function reconcileWorkflowChild(engine, parent, nodeId, actor) {
  return engine.reconcileChildWorkflow({ runId: parent.id, nodeId, actor, expectedRunDigest: runValidationDigest(parent) });
}

// A Host can fail to confirm an adapter binding after Core has committed a run.
export class WorkflowBindingError extends Error {
  constructor(run, cause) {
    super('Graph run ' + run.id + ' was created. Host adapter binding could not be verified. ' +
      (cause instanceof Error ? cause.message : String(cause)), { cause });
    this.run = run;
  }
}

export async function startRunReceipt(engine, args) {
  try { return { run: await engine.startRun(args) }; }
  catch (error) {
    if (!(error instanceof WorkflowBindingError)) throw error;
    return { run: error.run, bindingError: error.message };
  }
}

/** A trusted embedding facade. Authentication and issue access remain Host responsibilities. */
export function createWorkflowRuntime({ engine, dispatch } = {}) {
  if (!engine || typeof engine.startRun !== 'function' || typeof engine.getRun !== 'function') {
    throw new Error('Workflow runtime requires a GraphEngine');
  }
  if (dispatch !== undefined && typeof dispatch !== 'function') throw new Error('dispatch must be a function');

  async function statusOf(run, seen = new Set()) {
    if (seen.has(run.id)) throw new Error('Recursive workflow run linkage');
    seen.add(run.id);
    if (run.parentWorkflow && run.status === 'running') {
      let descendant = run;
      const lineage = new Set([run.id]);
      while (descendant.parentWorkflow) {
        const { runId, nodeId, attempt } = descendant.parentWorkflow;
        if (lineage.has(runId)) throw new Error('Recursive workflow run linkage');
        lineage.add(runId);
        const parent = await engine.getRun(runId), link = parent?.nodeStates?.[nodeId];
        if (parent?.status === 'paused') return 'paused';
        if (parent?.status === 'failed') return 'failed';
        if (parent?.status !== 'running' || link?.childRunId !== descendant.id ||
            link.attempts?.[attempt - 1]?.childRunId !== descendant.id || link.status !== 'waiting_child') return 'blocked';
        descendant = parent;
      }
    }
    if (run.workflowRetiredAt) return 'blocked';
    if (run.status === 'completed') return 'completed';
    if (run.status === 'stopped' || run.status === 'failed') return run.status;
    if (run.status === 'rework_required') return 'rework_required';
    if (engine.isHostRunSupported && !await engine.isHostRunSupported(run)) return 'blocked';
    if (run.status === 'paused') {
      const work = await engine.getWorkItems(run.id);
      return work.some(item => item.kind === 'human') || run.graph.nodes.some(node => node.type === 'end' &&
        node.output === 'human_decision_pending' && run.nodeStates[node.id]?.status === 'completed')
        ? 'waiting_for_human' : 'paused';
    }
    for (const node of run.graph.nodes.filter(item => item.type === 'workflow')) {
      const ns = run.nodeStates[node.id];
      if (ns?.status === 'child_blocked') return ['rework_required', 'failed'].includes(ns.childStatus) ? ns.childStatus : 'blocked';
      if (ns?.status !== 'waiting_child') continue;
      const child = await engine.getRun(ns.childRunId);
      if (!child || child.parentWorkflow?.runId !== run.id || child.parentWorkflow.nodeId !== node.id ||
          child.parentWorkflow.attempt !== ns.attempts.length) return 'blocked';
      const childStatus = await statusOf(child, seen);
      if (['waiting_for_human', 'paused', 'rework_required', 'blocked', 'stopped', 'failed'].includes(childStatus)) {
        return childStatus === 'stopped' ? 'blocked' : childStatus;
      }
    }
    const work = await engine.getWorkItems(run.id);
    if (work.some(item => item.kind === 'human')) return 'waiting_for_human';
    if (work.some(item => item.kind === 'blocked')) return 'blocked';
    if ((await engine.getBlockedNodes(run.id)).length) return 'blocked';
    return 'running';
  }

  function workflowHandle(run, status) {
    const handle = { runId: run.id, status, workflow: {
      packId: run.packId, packVersion: run.packVersion, graphId: run.graph.id, graphVersion: run.graph.version,
    } };
    if (run.status === 'completed' && run.graph.workflowContract) {
      handle.output = projectWorkflowOutput(run);
    }
    return handle;
  }

  async function result(run) {
    return { run, handle: workflowHandle(run, await statusOf(run)) };
  }

  return {
    async start(args) {
      const { run, bindingError } = await startRunReceipt(engine, args);
      if (bindingError) return { run, handle: workflowHandle(run, 'blocked'), bindingError };
      const errors = {};
      try { if (dispatch) await dispatch(run); }
      catch (error) { errors.dispatchError = error instanceof Error ? error.message : String(error); }
      try { return { ...await result(await engine.getRun(run.id)), ...errors }; }
      catch (error) {
        errors.readbackError = error instanceof Error ? error.message : String(error);
        return { run, handle: workflowHandle(run, run.status), ...errors };
      }
    },
    async inspect(runId) {
      const run = await engine.getRun(runId);
      if (!run) throw new Error('Run not found');
      return result(run);
    },
    async reconcile(runId, actor) {
      if (actor?.kind !== 'system') throw new Error('Workflow reconciliation requires a trusted system actor');
      let run = await engine.getRun(runId);
      if (!run) throw new Error('Run not found');
      if (run.status !== 'running') return result(run);
      for (const node of run.graph.nodes.filter(item => item.type === 'workflow')) {
        const ns = run.nodeStates[node.id];
        let child = null;
        if (ns?.status === 'pending' && (await engine.getReadyNodes(runId)).some(item => item.id === node.id)) {
          child = await engine.startChildWorkflow({ runId, nodeId: node.id, actor, expectedRunDigest: runValidationDigest(run) });
        } else if (ns?.status === 'waiting_child') {
          child = await engine.getRun(ns.childRunId);
        }
        // A retry presents the same durable child identity to the host. The host owns
        // dispatch reservations because Core cannot infer whether a prior call ran.
        if (dispatch && child?.status === 'running' && await engine.isDispatchEligible(child.id)) {
          await dispatch(child);
        }
        run = await engine.getRun(runId);
        if (run.status !== 'running') break;
        if (!child || run.nodeStates[node.id].childRunId !== child.id) continue;
        run = await reconcileWorkflowChild(engine, run, node.id, actor);
        if (run.status !== 'running') break;
      }
      return result(run);
    },
  };
}
