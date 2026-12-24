/**
 * Side-effect-free Maintenance job protocol labels.
 *
 * Importing these constants must not construct a database, load node:sqlite or grant a claim.
 */
export const MAINTENANCE_JOB_SCHEMA_VERSION = 8;

/** Stable label for one currently claimed maintenance execution attempt; not a serialized field. */
export const MAINTENANCE_EXECUTION_CLAIM_VERSION = 'maintenance-execution-claim-v1' as const;
