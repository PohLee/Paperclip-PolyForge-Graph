// All operations are scoped before SQL is constructed. Policy append and head
// CAS are separate primitives; callers must use a single transaction for both.
export function scoped(db, companyId, projectId) {
  if (!/^plugin_[a-z0-9_]+$/.test(db?.namespace ?? '') || !companyId || !projectId || typeof companyId !== 'string' || typeof projectId !== 'string') throw new TypeError('Invalid database scope');
  const table = name => {
    if (!/^graph_eff_[a-z_]+$/.test(name)) throw new TypeError('Invalid efficiency table');
    return `${db.namespace}.${name}`;
  };
  return { db, companyId, projectId, table };
}
const json = value => JSON.stringify(value);
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
const revision = n => Number.isSafeInteger(n) && n > 0;
const checkRevision = n => { if (!revision(n)) throw new TypeError('Invalid revision'); };

export async function readPolicyHead(db, companyId, projectId) {
  const s = scoped(db, companyId, projectId);
  const rows = await db.query(`SELECT revision,digest FROM ${s.table('graph_eff_policy_head')} WHERE company_id=$1 AND project_id=$2`, [companyId,projectId]);
  return rows[0] ? { revision: Number(rows[0].revision), digest: rows[0].digest } : null;
}
export async function readPolicy(db, companyId, projectId, rev) {
  checkRevision(rev); const s = scoped(db, companyId, projectId);
  const rows = await db.query(`SELECT revision,doc,digest,actor,authority_ref,created_at FROM ${s.table('graph_eff_policy')} WHERE company_id=$1 AND project_id=$2 AND revision=$3`, [companyId,projectId,rev]);
  const row = rows[0]; return row ? { revision:Number(row.revision), doc:parse(row.doc), digest:row.digest, actor:parse(row.actor), authorityRef:row.authority_ref, createdAt:row.created_at } : null;
}
export async function appendPolicyRevision(db, companyId, projectId, record) {
  checkRevision(record.revision); const s = scoped(db, companyId, projectId);
  if (!record.digest || !record.actor || !record.authorityRef || !record.doc || record.doc.scope?.companyId !== companyId || record.doc.scope?.projectId !== projectId) throw new TypeError('Invalid policy revision or scope');
  const result = await db.execute(`INSERT INTO ${s.table('graph_eff_policy')} (company_id,project_id,revision,doc,digest,actor,authority_ref) VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7) ON CONFLICT DO NOTHING`, [companyId,projectId,record.revision,json(record.doc),record.digest,json(record.actor),record.authorityRef]);
  return result.rowCount === 1;
}
export async function compareAndSetPolicyHead(db, companyId, projectId, expected, next) {
  const s = scoped(db, companyId, projectId); checkRevision(next?.revision);
  if (!next.digest || (expected !== null && (!revision(expected?.revision) || !expected.digest)) || next.revision !== (expected?.revision ?? 0) + 1) throw new TypeError('Invalid policy head');
  const result = expected === null
    ? await db.execute(`INSERT INTO ${s.table('graph_eff_policy_head')} (company_id,project_id,revision,digest) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`, [companyId,projectId,next.revision,next.digest])
    : await db.execute(`UPDATE ${s.table('graph_eff_policy_head')} SET revision=$5,digest=$6 WHERE company_id=$1 AND project_id=$2 AND revision=$3 AND digest=$4`, [companyId,projectId,expected.revision,expected.digest,next.revision,next.digest]);
  return result.rowCount === 1;
}
export async function saveReport(db, companyId, projectId, report) {
  checkRevision(report.revision); checkRevision(report.policyRevision); const s = scoped(db, companyId, projectId);
  if (!report.audience || !report.basis || !report.reportDigest || !report.attachmentRef || (report.supersedes != null && !revision(report.supersedes))) throw new TypeError('Invalid report');
  const result = await db.execute(`INSERT INTO ${s.table('graph_eff_report')} (company_id,project_id,revision,audience,basis,policy_revision,report_digest,attachment_ref,supersedes) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9) ON CONFLICT DO NOTHING`, [companyId,projectId,report.revision,report.audience,json(report.basis),report.policyRevision,report.reportDigest,report.attachmentRef,report.supersedes ?? null]);
  return result.rowCount === 1;
}
export async function readReport(db, companyId, projectId, rev, audience) {
  checkRevision(rev); if (!audience) throw new TypeError('Invalid audience'); const s = scoped(db, companyId, projectId);
  const rows = await db.query(`SELECT revision,audience,basis,policy_revision,report_digest,attachment_ref,supersedes,created_at FROM ${s.table('graph_eff_report')} WHERE company_id=$1 AND project_id=$2 AND revision=$3 AND audience=$4`, [companyId,projectId,rev,audience]);
  const row = rows[0]; return row ? { revision:Number(row.revision), audience:row.audience, basis:parse(row.basis), policyRevision:Number(row.policy_revision), reportDigest:row.report_digest, attachmentRef:row.attachment_ref, supersedes:row.supersedes == null ? null : Number(row.supersedes), createdAt:row.created_at } : null;
}
export async function appendReportAccess(db, companyId, projectId, entry) {
  checkRevision(entry.reportRevision); const s = scoped(db, companyId, projectId);
  if (!entry.viewer || !entry.ref) throw new TypeError('Invalid access log');
  const result = await db.execute(`INSERT INTO ${s.table('graph_eff_access_log')} (company_id,project_id,report_revision,viewer,ref) VALUES ($1,$2,$3,$4,$5)`, [companyId,projectId,entry.reportRevision,entry.viewer,entry.ref]);
  return result.rowCount === 1;
}
