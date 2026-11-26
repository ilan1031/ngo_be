import 'dotenv/config';
import { createApp } from './app.js';
import { getSecret } from './lib/auth/session.js';
import { runReminders } from './lib/events/hub.js';
import { startKeepAlive } from './lib/health.js';

getSecret(); // Fail at startup, not on the first sign-in, when production has no real AUTH_SECRET.

const port = Number(process.env.PORT) || 4000;
const server = createApp().listen(port, () => {
  console.log(`[api] listening on http://localhost:${port}`);
});
// Load balancers reuse connections for up to a minute; closing them sooner causes dropped requests.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;

startKeepAlive();

// Event reminders: check every 10 minutes. Each reminder goes out once, so restarts and the
// /api/cron/reminders endpoint can overlap safely. Set REMINDERS_DISABLED=1 to turn this off.
if (process.env.REMINDERS_DISABLED !== '1') {
  setInterval(() => void runReminders().catch((err) => console.error('[reminders]', err)), 10 * 60_000).unref();
}
