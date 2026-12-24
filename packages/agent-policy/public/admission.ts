/** Public integrity helper; issuing or consuming a Lease remains server-owned. */
export {
    AGENT_TASK_KINDS,
    WORLDBOOK_PREPARATION_POLICY_VERSION,
    agentToolSetDigest,
    admissionLimitsFromBudgetProfile,
    admissionLimitsFromGatewayBudgetProfileV3,
    admissionRequestDigest,
    normalizeAdmissionRequest,
} from '../src/admission.ts';
/** Pure lane decision only; activation, quota and durable evidence stay host-owned. */
export { AGENT_LANE_PERMANENT_KILL_REASONS, evaluateAgentLaneRollout, narrowAgentRolloutState } from '../src/lane-rollout.ts';
