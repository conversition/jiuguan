import { agentCapabilitiesForAdmission } from './agent-capability-binding.ts';
import type { AgentCapabilityControlRow, AgentControlStore } from './agent-control-store.ts';
import type { MaintenanceRuntimeObservation } from './maintenance-harness-service.ts';
import { MAINTENANCE_POLICY_VERSION, type MaintenanceTaskKind } from './maintenance-types.ts';
import {
  MAINTENANCE_CAPABILITY_PROTOCOL_KILL_REASON,
} from './maintenance-protocol-reasons.ts';

export {
  MAINTENANCE_CAPABILITY_PROTOCOL_KILL_REASON,
  MAINTENANCE_MULTI_TASK_PROTOCOL_KILL_REASON,
} from './maintenance-protocol-reasons.ts';

export interface MaintenanceProtocolCircuitResult {
  readonly stoppedCapabilities: readonly AgentCapabilityControlRow['capabilityId'][];
  readonly failureStreakIncidentGroups: readonly string[];
  readonly laneEscalated: boolean;
}

const TASK_INCIDENT_GROUP: Readonly<Record<MaintenanceTaskKind, string>> = Object.freeze({
  memory_consolidation: 'maintenance.memory',
  rolling_summary: 'maintenance.memory',
  branch_index: 'maintenance.branch-arc',
  npc_state: 'maintenance.npc',
  worldbook_repair: 'maintenance.worldbook',
});

/**
 * A short streak of unrecovered failures pauses only the affected capability.
 * Clean runs reset the streak; old-window completions remain diagnostic only.
 */
export function recordMaintenanceProtocolCircuit(
  store: AgentControlStore,
  input: MaintenanceRuntimeObservation,
): MaintenanceProtocolCircuitResult {
  if (input.invalidCalls !== input.rejections.length
    || (input.outcome === 'clean' && input.invalidCalls !== 0)
    || (input.outcome !== 'clean' && input.invalidCalls < 1)) {
    throw new Error('maintenance-protocol-observation-invalid');
  }
  const recorded = store.recordMaintenanceProtocolRunOutcome({
    quotaReservationDigest: input.quotaReservationDigest,
    windowSequence: input.windowSequence,
    incidentGroup: TASK_INCIDENT_GROUP[input.taskKind],
    taskKind: input.taskKind,
    runId: input.runId,
    outcome: input.outcome,
    rejections: input.rejections,
  });
  if (!recorded.currentWindow || input.outcome !== 'failed' || recorded.sameGroupFailureStreak < 3) {
    return Object.freeze({
      stoppedCapabilities: Object.freeze([]),
      failureStreakIncidentGroups: recorded.failureStreakIncidentGroups,
      laneEscalated: false,
    });
  }

  const stoppedCapabilities: AgentCapabilityControlRow['capabilityId'][] = [];
  const capabilities = agentCapabilitiesForAdmission({
    taskKind: input.taskKind,
    policyVersion: MAINTENANCE_POLICY_VERSION,
  });
  for (const capabilityId of capabilities) {
    const current = store.capabilityControl(capabilityId);
    if (current.killedReason !== null) continue;
    try {
      store.killCapabilityCas(
        capabilityId,
        MAINTENANCE_CAPABILITY_PROTOCOL_KILL_REASON,
        current.revision,
      );
      stoppedCapabilities.push(capabilityId);
    } catch (error) {
      // A concurrent operator/circuit action wins. Only suppress the benign
      // race where the capability is already stopped after re-read.
      if (store.capabilityControl(capabilityId).killedReason === null) throw error;
    }
  }
  return Object.freeze({
    stoppedCapabilities: Object.freeze(stoppedCapabilities),
    failureStreakIncidentGroups: recorded.failureStreakIncidentGroups,
    laneEscalated: false,
  });
}
