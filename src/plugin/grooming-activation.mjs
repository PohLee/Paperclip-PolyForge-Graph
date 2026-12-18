// Operator activation of codebase grooming on Graph (docs/grooming-activation.md).
//
// This module has no imports so the plugin manifest can use its schema. The activation
// document itself is owned by the shared policy in Stacks (grooming-capabilities.mjs); the
// checks here only reject a document that cannot be one when the operator saves the plugin
// configuration. Every field is checked again, with exact reasons, each time grooming is used.

/** Where the operator document lives: this company's plugin configuration. */
export const GROOMING_ACTIVATION_CONFIG_PATH = 'codebaseGrooming.activation';
const levels = ['experimental', 'validated', 'production'];

export const groomingActivationSchema = {
  type: 'object',
  description: 'Operator opt-in for unvalidated codebase grooming, one document per company. Nothing enables grooming by default. ' +
    'Create the document with the grooming-activation-draft company command (Company operations > Codebase grooming), ' +
    'read it, then paste it here. Remove it to revoke. It pins the Graph release and the ADLC pack, so an upgrade needs a new document.',
  required: ['kind', 'version', 'scope', 'host', 'pack', 'acknowledgement', 'capabilities'],
  properties: {
    kind: { const: 'grooming-activation' },
    version: { const: 1 },
    scope: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'The company ID this activation is for.' } } },
    host: { type: 'object', required: ['id', 'version'], properties: { id: { type: 'string' }, version: { type: 'string' } } },
    pack: { type: 'object', required: ['id', 'version'], properties: { id: { type: 'string' }, version: { type: 'string' } } },
    acknowledgement: { type: 'object', required: ['statement', 'by', 'at'], properties: {
      statement: { type: 'string' }, by: { type: 'string' }, at: { type: 'string', description: 'UTC time of the acknowledgement.' } } },
    expiresAt: { type: 'string', description: 'Optional UTC time that ends the experiment.' },
    capabilities: { type: 'object', description: 'Capabilities to turn on. One that is not listed, or listed with enabled false, stays off.',
      additionalProperties: { type: 'object', properties: {
        level: { enum: levels }, version: { type: 'string' }, enabled: { type: 'boolean' } } } },
  },
};

const record = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && value.trim() !== '';

/** Shape errors of the `codebaseGrooming` configuration block, for onValidateConfig. */
export function groomingActivationConfigErrors(config) {
  const errors = new Set();
  const block = config?.codebaseGrooming;
  if (block === undefined || block === null) return [];
  if (!record(block)) return ['grooming-config-invalid'];
  if (block.maintenanceAdmission !== undefined && typeof block.maintenanceAdmission !== 'boolean') errors.add('grooming-config-invalid');
  if (block.standaloneMaintenance !== undefined && typeof block.standaloneMaintenance !== 'boolean') errors.add('grooming-config-invalid');
  const doc = block.activation;
  if (doc === undefined) return [...errors];
  if (!record(doc) || doc.kind !== 'grooming-activation' || doc.version !== 1 || !record(doc.capabilities) ||
      !record(doc.scope) || !text(doc.scope.id) || !record(doc.host) || !text(doc.host.id) || !text(doc.host.version) ||
      !record(doc.pack) || !text(doc.pack.id) || !text(doc.pack.version) ||
      !record(doc.acknowledgement) || !text(doc.acknowledgement.statement) || !text(doc.acknowledgement.by) || !text(doc.acknowledgement.at) ||
      (doc.expiresAt !== undefined && !text(doc.expiresAt))) errors.add('grooming-activation-invalid');
  else for (const entry of Object.values(doc.capabilities))
    if (!record(entry) || (entry.level !== undefined && !levels.includes(entry.level)) ||
        (entry.version !== undefined && !text(entry.version)) || (entry.enabled !== undefined && typeof entry.enabled !== 'boolean'))
      errors.add('grooming-activation-invalid');
  return [...errors];
}

/** The configured document, or undefined when none is configured. */
export const configuredGroomingActivation = config => config?.codebaseGrooming?.activation ?? undefined;
