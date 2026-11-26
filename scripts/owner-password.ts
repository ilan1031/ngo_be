// Sets a new password for the Super Admin:
//   npm run owner:password
//
// For when the owner cannot sign in. Only that account changes; it is signed out everywhere.
// The password is typed here, shown as ****, and only its hash is stored.
import 'dotenv/config';
import { hashPassword, verifyPassword } from '../src/lib/auth/password.js';
import { passwordPolicyErrors } from '../src/lib/auth/policy.js';
import { findUserById, updateUserRecord } from '../src/lib/auth/user-store.js';
import { isSupabaseAdminConfigured } from '../src/lib/supabase.js';
import { superAdminEmail } from '../src/lib/tenancy.js';
import { readSecret } from './read-secret.js';

const TRIES = 3;

async function main() {
  if (!process.stdin.isTTY) throw new Error('Run this in a terminal window, so the password can be typed.');
  console.log(`Super Admin password for ${isSupabaseAdminConfigured() ? 'the LIVE Supabase database' : 'the local file store'}.\n`);

  const owner = await findUserById('usr-1');
  const email = superAdminEmail();
  if (!owner || owner.role !== 'Super Admin' || !email || owner.email.toLowerCase() !== email) {
    throw new Error('The Super Admin account is not set up for SUPER_ADMIN_EMAIL. Run npm run seed:live first.');
  }
  console.log(`Account: ${owner.email}`);
  console.log('Use 8 or more characters with an upper-case letter and a number.\n');

  for (let attempt = 1; attempt <= TRIES; attempt++) {
    const password = await readSecret('New password: ');
    const problems = passwordPolicyErrors(password);
    if (problems.length) {
      console.log(`Not accepted. The password needs ${problems.join(', ')}.\n`);
      continue;
    }
    if ((await readSecret('Type it again:  ')) !== password) {
      console.log('The two passwords do not match.\n');
      continue;
    }
    await updateUserRecord('usr-1', { passwordHash: await hashPassword(password), mustChangePassword: false, tempPasswordExpiresAt: null }, { revokeSessions: true });
    const saved = await findUserById('usr-1');
    if (!saved || !(await verifyPassword(password, saved.passwordHash))) throw new Error('The password was not saved. Try again.');
    console.log(`\nDone. Sign in as ${saved.email} with the new password.`);
    return;
  }
  throw new Error('Nothing was changed.');
}

main().catch((err) => {
  console.error(`\nFailed: ${(err as Error).message}`);
  process.exitCode = 1;
});
