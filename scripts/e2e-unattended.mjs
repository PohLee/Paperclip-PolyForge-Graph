import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

export async function unattendedRestart({ companyId, start }) {
  assert.match(companyId, /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i);
  const compose = (...args) => execFileSync('docker', ['compose', '-f', 'compose.e2e.yml', ...args],
    { encoding: 'utf8', timeout: 120_000 }).trim();
  const sql = query => compose('exec', '-T', 'db', 'psql', '-Atq', '-v', 'ON_ERROR_STOP=1', '-U', 'polyforge', 'paperclip', '-c', query);
  const namespace = 'plugin_polyforge_graph_ff7d84e8bb';
  const dispatch = namespace + '.graph_dispatch';
  sql(`ALTER TABLE ${dispatch} ADD CONSTRAINT fixture_unattended CHECK (company_id<>'${companyId}') NOT VALID`);
  let run;
  try {
    run = (await start()).data.run;
    assert.match(run.id, /^[a-zA-Z0-9_-]+$/);
    assert.equal(sql(`SELECT count(*) FROM ${dispatch} WHERE company_id='${companyId}' AND graph_run_id='${run.id}'`), '0');
    compose('stop', 'paperclip');
  } finally {
    sql(`ALTER TABLE ${dispatch} DROP CONSTRAINT fixture_unattended`);
    compose('start', 'paperclip');
  }
  // Only observe PostgreSQL after restart. Dashboard reads can consume a decision.
  const deadline = Date.now() + 9 * 60_000;
  let status;
  do {
    status = sql(`SELECT document->>'status' FROM ${namespace}.graph_state WHERE company_id='${companyId}'
      AND section='runs' AND entry='${run.id}'`);
    if (status === 'completed') break;
    assert.ok(['running','paused'].includes(status), status);
    await delay(2500);
  } while (Date.now() < deadline);
  assert.equal(status, 'completed', 'the restarted company did not finish unattended');
  const [issues, identities] = sql(`SELECT count(*),count(DISTINCT origin_id) FROM public.issues
    WHERE company_id='${companyId}' AND origin_kind='plugin:pohlee.polyforge-graph:node'
      AND starts_with(origin_id,'${run.id}:')`).split('|').map(Number);
  assert.ok(issues > 0);
  assert.equal(issues, identities, 'a Graph attempt produced duplicate native issues');
  console.log(`Recovered ${run.id} after restart, ${issues} distinct native assignments, no owner dispatch.`);
  return run.id;
}
