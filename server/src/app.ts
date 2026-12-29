import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import helmet from 'helmet';
import { config } from './config.ts';
import { integrationRouter } from './integration/router.ts';
import { AppError } from './lib/errors.ts';
import { prisma } from './lib/prisma.ts';
import { authenticate, csrf, requirePasswordChanged } from './middleware/auth.ts';
import { errorHandler } from './middleware/errors.ts';
import { attendanceRouter, leaveRouter } from './routes/attendance.ts';
import { authRouter } from './routes/auth.ts';
import { companiesRouter, installationsRouter, webhookMonitorRouter } from './routes/companies.ts';
import { customersRouter } from './routes/customers.ts';
import { leadsRouter } from './routes/leads.ts';
import { auditRouter, dashboardRouter, reportsRouter } from './routes/insights.ts';
import { messagesRouter } from './routes/messages.ts';
import { notificationsRouter } from './routes/notifications.ts';
import { paymentsRouter, proposalsRouter, servicesRouter } from './routes/services.ts';
import { settingsRouter } from './routes/settings.ts';
import { ticketsRouter } from './routes/tickets.ts';
import { rolesRouter, usersRouter } from './routes/users.ts';
import { webhooksRouter } from './webhooks/router.ts';

export function createApp() {
  const app = express();
  app.set('trust proxy', config.trustProxy);
  app.disable('x-powered-by');
  app.use(helmet({
    contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], styleSrc: ["'self'", "'unsafe-inline'"], imgSrc: ["'self'", 'data:', 'blob:', ...(config.map.tileOrigin ? [config.map.tileOrigin] : [])], upgradeInsecureRequests: config.secureCookies ? [] : null } },
    strictTransportSecurity: config.secureCookies,
  }));

  app.get('/api/health', async (_req, res) => {
    await prisma.$queryRaw`SELECT 1`;
    res.json({ ok: true });
  });

  app.use('/api', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use('/api/integration/v1', integrationRouter); // API keys and signatures, no cookies
  app.use('/api/webhooks', webhooksRouter); // installation keys and signatures, no cookies

  const api = express.Router();
  api.use(csrf, express.json({ limit: '1mb' }));
  api.use('/auth', authRouter);
  api.use(authenticate, requirePasswordChanged); // everything below needs a signed-in user
  api.use('/dashboard', dashboardRouter);
  api.use('/customers', customersRouter);
  api.use('/leads', leadsRouter);
  api.use('/tickets', ticketsRouter);
  api.use('/services', servicesRouter);
  api.use('/proposals', proposalsRouter);
  api.use('/payments', paymentsRouter);
  api.use('/notifications', notificationsRouter);
  api.use('/messages', messagesRouter);
  api.use('/reports', reportsRouter);
  api.use('/users', usersRouter);
  api.use('/roles', rolesRouter);
  api.use('/audit', auditRouter);
  api.use('/settings', settingsRouter);
  api.use('/attendance', attendanceRouter);
  api.use('/leave', leaveRouter);
  api.use('/companies', companiesRouter);
  api.use('/installations', installationsRouter);
  api.use('/webhook-monitor', webhookMonitorRouter);
  api.use(() => { throw new AppError(404, 'NOT_FOUND', 'Unknown endpoint.'); });
  app.use('/api', api);

  // In production this process also serves the built web app.
  const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
  if (existsSync(path.join(web, 'index.html'))) {
    app.use('/assets', express.static(path.join(web, 'assets'), { immutable: true, maxAge: '1y', fallthrough: false }));
    app.use(express.static(web, { index: false }));
    app.get('/{*path}', (_req, res) => res.sendFile('index.html', { root: web, headers: { 'Cache-Control': 'no-cache' } }));
  }

  app.use(errorHandler);
  return app;
}
