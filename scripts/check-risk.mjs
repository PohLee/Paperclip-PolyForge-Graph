import { readFileSync } from 'node:fs';
import { normalTicketIds, checkBatch } from '../src/core/risk-brief.mjs';

const [plan, data, locale, ...extra] = process.argv.slice(2);
if (!plan || !data || extra.length) throw Error('Usage: node scripts/check-risk.mjs technical_tickets.json risk.json [zh|en]');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
console.log(JSON.stringify(checkBatch(read(data), normalTicketIds(read(plan)), locale), null, 2));
