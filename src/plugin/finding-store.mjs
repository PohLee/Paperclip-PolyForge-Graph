import { schedulingTable } from './scheduling-store.mjs';
const json = value => JSON.stringify(value);
const parse = value => typeof value === 'string' ? JSON.parse(value) : value;
export async function insertOriginal(db, companyId, deliveryKey, findingId, seatId, binding, original) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_finding_original')} (company_id,delivery_key,finding_id,seat_id,binding,original) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb)`, [companyId,deliveryKey,findingId,seatId,json(binding),json(original)]);
}
export async function insertDisposition(db, companyId, deliveryKey, findingId, revision, disposition, actor) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_finding_restricted')} (company_id,delivery_key,finding_id,revision,disposition,actor) VALUES ($1,$2,$3,$4,$5::jsonb,$6)`, [companyId,deliveryKey,findingId,revision,json(disposition),actor]);
}
export async function insertVote(db, companyId, deliveryKey, seatId, bindingId, vote) {
  return db.execute(`INSERT INTO ${schedulingTable(db, 'graph_vote')} (company_id,delivery_key,seat_id,binding_id,vote) VALUES ($1,$2,$3,$4,$5::jsonb)`, [companyId,deliveryKey,seatId,bindingId,json(vote)]);
}
// Seat projections never query the restricted table or another seat's originals.
export async function projectSeatFindings(db, companyId, deliveryKey, seatId) {
  const rows = await db.query(`SELECT finding_id,binding,original,created_at FROM ${schedulingTable(db, 'graph_finding_original')} WHERE company_id=$1 AND delivery_key=$2 AND seat_id=$3 ORDER BY finding_id`, [companyId,deliveryKey,seatId]);
  return rows.map(row => ({ ...row, binding: parse(row.binding), original: parse(row.original) }));
}
export async function listRestricted(db, companyId, deliveryKey) {
  const rows = await db.query(`SELECT finding_id,revision,disposition,actor,created_at FROM ${schedulingTable(db, 'graph_finding_restricted')} WHERE company_id=$1 AND delivery_key=$2 ORDER BY finding_id,revision`, [companyId,deliveryKey]);
  return rows.map(row => ({ ...row, disposition: parse(row.disposition) }));
}
export async function listVotes(db, companyId, deliveryKey) {
  const rows = await db.query(`SELECT seat_id,binding_id,vote,created_at FROM ${schedulingTable(db, 'graph_vote')} WHERE company_id=$1 AND delivery_key=$2 ORDER BY seat_id,binding_id`, [companyId,deliveryKey]);
  return rows.map(row => ({ ...row, vote: parse(row.vote) }));
}
