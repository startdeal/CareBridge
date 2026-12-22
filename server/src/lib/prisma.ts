import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma, PrismaClient } from '../generated/prisma/client.ts';
import { config } from '../config.ts';

const schema = new URL(config.databaseUrl).searchParams.get('schema') ?? undefined;
export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: config.databaseUrl, options: '-c TimeZone=UTC', max: config.dbPoolMax, connectionTimeoutMillis: 10_000 }, { schema }) });
export type Tx = Prisma.TransactionClient;
export { Prisma };

/** Runs `fn` in a database transaction. */
export const transaction = <T>(fn: (tx: Tx) => Promise<T>) => prisma.$transaction(fn, { timeout: 20_000, maxWait: 10_000 });

export const isUniqueViolation = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002';
