// All background work: inbound webhook events, outbound webhook deliveries, clean-up, lead follow-up reminders and ticket deadline reminders.
import { config } from './config.ts';
import { startWorker } from './integration/worker.ts';
import { startQueue } from './webhooks/queue.ts';
import { startLeadReminders } from './services/leads.ts';
import { startSlaReminders } from './services/sla.ts';

export function startWorkers() {
  const stopOutbound = startWorker();
  const stopQueue = startQueue(config.workerConcurrency);
  const stopReminders = startLeadReminders();
  const stopDeadlines = startSlaReminders();
  return async () => { stopOutbound(); stopReminders(); stopDeadlines(); await stopQueue(); };
}
