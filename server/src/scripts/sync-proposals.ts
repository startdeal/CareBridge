// Sends SocialSell the sent proposals it is missing (see syncHistoricalProposals). Lists them first; nothing is
// queued without --apply. Usage: npm run sync:proposals [-- --apply]
import { prisma, transaction } from '../lib/prisma.ts';
import { syncHistoricalProposals } from '../services/proposals.ts';

const apply = process.argv.includes('--apply');
const r = await transaction((tx) => syncHistoricalProposals(tx, { type: 'SYSTEM', id: null, name: 'Proposal sync' }, { dryRun: !apply }));
console.log(`Checked ${r.checked} sent proposals of SocialSell customers.`);
for (const q of r.queued) console.log(`  ${apply ? 'queued' : 'would send'} ${q.number}: ${[q.sent && 'the proposal', q.status && 'its current status'].filter(Boolean).join(' and ')}`);
for (const s of r.skipped) console.log(`  skipped ${s.number}: ${s.reason}`);
for (const n of r.waiting) console.log(`  on its way ${n}`);
if (!r.queued.length) console.log('  Nothing to send.');
else if (!apply) console.log('Nothing was sent. Run again with --apply to send them.');
await prisma.$disconnect();
