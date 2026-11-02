import 'dotenv/config';
import { createApp } from './app.js';
import { getSecret } from './lib/auth/session.js';

getSecret(); // Fail at startup, not on the first sign-in, when production has no real AUTH_SECRET.

const port = Number(process.env.PORT) || 4000;
createApp().listen(port, () => {
  console.log(`[api] listening on http://localhost:${port}`);
});
