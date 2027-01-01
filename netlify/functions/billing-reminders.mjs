import { runScheduledBillingReminders } from '../lib/billing-reminders.mjs';

// Hourly: trial reminders 7 days ahead and annual renewal reminders 30 days ahead.
export default async function handler() {
  await runScheduledBillingReminders();
}

export const config = { schedule: '7 * * * *' };
