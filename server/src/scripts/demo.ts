// Fills a demo database with sample records. Refuses to touch any database not named *_demo.
import type { Priority, TicketCategory } from '@sscc/shared';
import { hashPassword } from '../lib/crypto.ts';
import { prisma, transaction } from '../lib/prisma.ts';
import type { Actor } from '../services/context.ts';
import { createCustomer } from '../services/customers.ts';
import { createProposal, setProposalStatus } from '../services/proposals.ts';
import * as tickets from '../services/tickets.ts';
import { seedDemoUsers, seedRoles, seedServices } from './seed-data.ts';

if (!/_demo(\?|$)/.test(process.env.DATABASE_URL ?? '')) throw new Error('Demo data can only be loaded into a database whose name ends in "_demo".');
if (await prisma.user.count()) { console.log('Demo data is already loaded.'); await prisma.$disconnect(); process.exit(0); }

/** Demo sign-ins; they exist only in the demo database. */
const DEMO_PASSWORD = 'demo-control-center';
const { admin, manager } = await seedRoles(prisma);
await seedServices(prisma);
const passwordHash = await hashPassword(DEMO_PASSWORD);
const user = async (name: string, email: string, roleId: string): Promise<Actor & { id: string }> => ({ type: 'USER', name, id: (await prisma.user.create({ data: { name, email, roleId, passwordHash } })).id });
const boss = await user('Demo Admin', 'admin@demo.test', admin.id);
const team = [await user('Priya Raman', 'manager@demo.test', manager.id), await user('Tomás Vidal', 'tomas@demo.test', manager.id)];
await seedDemoUsers(prisma);

const people: [string, string, string][] = [['Leena Thomas', 'Bloom & Bark', 'Growth'], ['Marcus Hale', 'Northside Cycles', 'Starter'], ['Aisha Noor', 'Noor Textiles', 'Business'], ['Joel Park', 'Park Street Bakery', 'Starter'], ['Sana Iyer', 'Iyer Organics', 'Growth'], ['Diego Ruiz', 'Ruiz Auto Parts', 'Enterprise'], ['Hana Sato', 'Sato Ceramics', 'Growth'], ['Omar Farouk', 'Farouk Electronics', 'Business']];
const customers = [];
for (const [i, [name, company, plan]] of people.entries()) customers.push(await transaction((tx) => createCustomer(tx, boss, { name, company, plan, email: `${name.split(' ')[0]!.toLowerCase()}@${company.toLowerCase().replace(/[^a-z]/g, '')}.example`, phone: `+91 98450 1${String(1000 + i * 37)}`, socialSellAccountId: `SSA-${1042 + i}`, purchaseDate: new Date(Date.UTC(2026, i, 4 + i)), status: i === 3 ? 'INACTIVE' : 'ACTIVE' })));

type Row = [subject: string, description: string, priority: Priority, category: TicketCategory, module: string];
const rows: Row[] = [
  ['Orders are not syncing from Instagram', 'Since this morning no new Instagram orders appear in our dashboard. We have missed at least six orders.', 'URGENT', 'BUG', 'Social channels'],
  ['Checkout page shows an error for all customers', 'Every customer sees "Payment could not be started". This is blocking all sales.', 'URGENT', 'BUG', 'Orders'],
  ['Add WhatsApp messages to the inbox', 'Most of our customers write on WhatsApp. Can we answer them from SocialSell?', 'NORMAL', 'INTEGRATION', 'Inbox'],
  ['Automatic replies send twice', 'Customers receive the same automatic reply two times. It looks unprofessional.', 'HIGH', 'BUG', 'Automation'],
  ['How do I change my invoice address?', 'We moved offices and need the new address on future invoices.', 'LOW', 'BILLING', 'Account & billing'],
  ['Loyalty points for repeat buyers', 'We would like a points scheme built into our shop. Could you quote for this?', 'NORMAL', 'CUSTOM_DEVELOPMENT', 'Orders'],
  ['Catalogue import fails over 500 products', 'The upload stops at 500 rows without an error message.', 'HIGH', 'BUG', 'Catalogue'],
  ['Dark colours for the product page', 'A small thing, but our brand is dark and the product page is always white.', 'LOW', 'FEATURE_REQUEST', 'Catalogue'],
  ['Training for two new colleagues', 'Can someone show our new team members how to use the inbox?', 'NORMAL', 'TRAINING', 'Inbox'],
  ['Weekly sales report by email', 'It would save time to get the sales report every Monday.', 'NORMAL', 'FEATURE_REQUEST', 'Reports'],
];
const days = [0.1, 0.4, 1, 2, 3, 4, 6, 8, 11, 13, 15, 18, 20, 23, 25, 28];
for (const [i, ago] of [...days].reverse().entries()) {
  const n = days.length - 1 - i;
  const [subject, description, priority, category, module] = rows[n % rows.length]!;
  const c = customers[n % customers.length]!, who = team[n % 2]!, id = (await transaction((tx) => tickets.createTicket(tx, boss, { customerId: c.id, subject, description, priority, category, module }))).id;
  const created = new Date(Date.now() - ago * 86_400_000);
  await prisma.ticket.update({ where: { id }, data: { createdAt: created, lastActivityAt: created } });
  if (n < 2) continue;
  await transaction((tx) => tickets.assignTicket(tx, boss, id, who.id));
  if (n % 4 === 1) { await transaction((tx) => tickets.changeStatus(tx, who, id, 'UNDER_REVIEW')); continue; }
  await transaction((tx) => tickets.addReply(tx, who, id, { body: `Hello ${c.name.split(' ')[0]}, thank you for the details. I am looking into this now.` }));
  await transaction((tx) => tickets.addReply(tx, who, id, { body: 'Thank you. Please let me know if you need anything else from us.', fromCustomer: true }));
  await transaction((tx) => tickets.addNote(tx, who, id, 'Checked the logs. Likely related to last week\'s release.'));
  await transaction((tx) => tickets.changeStatus(tx, who, id, n % 5 === 0 ? 'WAITING_FOR_CUSTOMER' : 'IN_PROGRESS'));
  if (category === 'INTEGRATION' || category === 'CUSTOM_DEVELOPMENT') {
    const p = await transaction((tx) => createProposal(tx, who, { customerId: c.id, ticketId: id, title: subject, description: 'Design, build, testing and one month of support.', estimatedPrice: 45000 + n * 2500, estimatedDays: 14, currency: 'INR', internalNotes: 'Can reuse work from an earlier project.' }));
    if (n < 10) await transaction((tx) => setProposalStatus(tx, who, p.id, 'SENT'));
  } else if (n > 5) {
    await transaction((tx) => tickets.changeStatus(tx, who, id, 'COMPLETED', 'Fixed and confirmed with the customer.'));
    await prisma.ticket.update({ where: { id }, data: { resolvedAt: new Date(created.getTime() + (6 + n * 3) * 3_600_000), firstResponseAt: new Date(created.getTime() + (1 + (n % 4)) * 3_600_000) } });
  }
}
console.log('Demo data loaded.');
await prisma.$disconnect();
