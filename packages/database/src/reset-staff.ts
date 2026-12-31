/**
 * Reset ONE bank staff account to a fresh invitation (incident 31 Dec 2026).
 *
 *   node packages/database/dist/reset-staff.js --email someone@altbank.ng            # dry run: shows what would change
 *   node packages/database/dist/reset-staff.js --email someone@altbank.ng --confirm  # does it
 *   optional: --roles SUPER_ADMIN,INTERNAL_AUDITOR   (default: keep the account's current roles)
 *
 * With --confirm, in one transaction:
 *  1. ends the account's open sessions (kept, marked RESET_TO_INVITATION);
 *  2. removes its authenticator(s), so a compromised or published secret can never be used again;
 *  3. sets it to PENDING_MFA (it cannot sign in until the new authenticator is verified);
 *  4. cancels its unused invitation links (kept, marked revoked);
 *  5. creates a system invitation (no inviting user) with the chosen roles;
 * then emails the link with Resend. The account's id, email, name, history and audit trail are kept; nothing is deleted
 * except the authenticator secrets. One account per run, by name: it never resets staff in bulk.
 *
 * Needs DATABASE_URL, STATE_TOKEN_KEY and ADMIN_PORTAL_URL; RESEND_API_KEY and EMAIL_FROM to send the email (without them
 * the link is NOT printed: run again once they are set). Run only with authorisation from the database owners.
 */
import { hmacSha256Hex, randomToken } from '@araf/security';
import { createPrismaClient } from './index';
import { SANDBOX_STAFF_DOMAIN } from './demo-credentials';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main() {
  const email = (arg('email') ?? '').trim().toLowerCase();
  const confirm = process.argv.includes('--confirm');
  const portal = (process.env.ADMIN_PORTAL_URL ?? '').replace(/\/$/, '');
  const stateKey = process.env.STATE_TOKEN_KEY;
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new Error('Give one address: --email someone@altbank.ng');
  if (!portal || !stateKey) throw new Error('ADMIN_PORTAL_URL and STATE_TOKEN_KEY are required');
  if (email.endsWith(`@${SANDBOX_STAFF_DOMAIN}`)) throw new Error('Demo accounts are not reset: they stay suspended.');
  const prisma = createPrismaClient();
  try {
    const user = await prisma.user.findUnique({ where: { email }, include: { roles: { include: { role: true } } } });
    if (!user || user.type !== 'STAFF') throw new Error(`No bank staff account for ${email}`);
    const roleList = arg('roles');
    const roleCodes = roleList ? roleList.split(',').map((r) => r.trim()).filter(Boolean) : user.roles.map((r) => r.role.code);
    const known = await prisma.role.findMany({ where: { code: { in: roleCodes }, scope: 'STAFF' } });
    if (!roleCodes.length || known.length !== roleCodes.length) throw new Error(`Unknown or empty staff roles: ${roleCodes.join(',') || '(none)'}`);
    const [sessions, creds, invites] = await Promise.all([
      prisma.session.count({ where: { userId: user.id, revokedAt: null } }),
      prisma.mfaCredential.count({ where: { userId: user.id } }),
      prisma.userInvitation.count({ where: { email, acceptedAt: null, revokedAt: null } }),
    ]);
    console.log(`${email}: status ${user.status}; roles now ${user.roles.map((r) => r.role.code).join(',') || '(none)'} → invitation roles ${roleCodes.join(',')}`);
    console.log(`  would end ${sessions} open session(s), remove ${creds} authenticator(s), cancel ${invites} unused invitation(s), set PENDING_MFA, send a new invitation`);
    if (!confirm) {
      console.log('Dry run only. Add --confirm to do it.');
      return;
    }
    const token = randomToken('inv_', 40);
    await prisma.$transaction([
      prisma.session.updateMany({ where: { userId: user.id, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: 'RESET_TO_INVITATION' } }),
      prisma.mfaCredential.deleteMany({ where: { userId: user.id } }),
      prisma.user.update({ where: { id: user.id }, data: { status: 'PENDING_MFA', failedLoginCount: 0, lockedUntil: null } }),
      prisma.userInvitation.updateMany({ where: { email, acceptedAt: null, revokedAt: null }, data: { revokedAt: new Date() } }),
      prisma.userInvitation.create({
        data: { email, fullName: user.fullName, type: 'STAFF', roleCodes, tokenHash: hmacSha256Hex(stateKey, `token:${token}`), expiresAt: new Date(Date.now() + 7 * 24 * 3600_000) },
      }),
    ]);
    console.log(`${email}: reset done.`);
    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.EMAIL_FROM;
    if (!apiKey || !from) {
      console.log('RESEND_API_KEY / EMAIL_FROM not set: invitation NOT emailed. Run again with them set (this cancels this link and makes a new one).');
      return;
    }
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from,
        to: [email],
        subject: 'Set up your Pay with ARAF admin account again',
        text: `Hello ${user.fullName},\n\nYour Pay with ARAF admin account has been reset for security.\n\nSet a new password and add the account to your authenticator app again (you will scan a new QR code):\n${portal}/invite/${token}\n\nThis link expires in 7 days and works once. If you were not expecting it, tell the Pay with ARAF team.`,
      }),
      signal: AbortSignal.timeout(15_000),
    }).catch((e: Error) => ({ ok: false, status: 0 }) as unknown as Response);
    console.log(res.ok ? `${email}: invitation emailed.` : `${email}: invitation NOT emailed (Resend answered ${res.status}). Run again to send a new link.`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exit(1);
});
