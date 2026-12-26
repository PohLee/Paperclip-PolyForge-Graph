// Structural check only. The trusted ADLC adapter reconstructs both receipts and observes
// the current inventory and diff. No other graph may treat empty contract pins as present.
export function hasStandaloneMaintenanceAdmission(run) {
  const input = run?.input;
  const admission = input?.standalone_maintenance_admission;
  const receipt = input?.maintenance_admission_receipt;
  const pr = input?.pr_head;
  return run?.packId === 'adlc' && run.graph?.id === 'verification' && ['0.1.12', '0.1.13'].includes(run.graph.version) &&
    Array.isArray(input?.contract_pins) && input.contract_pins.length === 0 &&
    input.contract_merge_receipt === undefined && input.initial_contract_baseline === undefined && input.local_contract_revision === undefined &&
    admission?.kind === 'standalone-maintenance-admission' && admission.version === 1 &&
    receipt?.kind === 'maintenance-admission-receipt' && receipt.version === 1 &&
    input.grooming_handoff?.delivery?.destination === 'maintenance-change' && receipt.handoffId === input.grooming_handoff.id &&
    ['receiptId', 'maintenanceRunId', 'admissionDecisionId', 'contractDigest'].every(key =>
      typeof receipt[key] === 'string' && receipt[key].length > 0 && admission[key] === receipt[key]) &&
    !!pr?.repository && Number.isSafeInteger(pr.pullNumber) && !!pr.headSha &&
    ['repository', 'pullNumber', 'headSha'].every(key => admission[key] === pr[key] && receipt[key] === pr[key]);
}
