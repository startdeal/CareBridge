// Interactive: creates an administrator. Input is read from the terminal so no password lands in shell history.
import readline from 'node:readline/promises';
import { prisma } from '../lib/prisma.ts';
import { emailField } from '../lib/http.ts';
import { passwordField } from '../routes/auth.ts';
import { createAdmin } from './seed-data.ts';

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const name = (await rl.question('Name: ')).trim() || 'Administrator';
const email = emailField.parse(await rl.question('Email: '));
const password = passwordField.parse(await rl.question('Password (10+ characters): '));
rl.close();
await createAdmin(prisma, { name, email, password, mustChangePassword: false });
console.log(`Created administrator ${email}.`);
await prisma.$disconnect();
