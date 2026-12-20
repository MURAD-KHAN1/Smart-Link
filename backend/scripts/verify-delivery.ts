import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { env } from '../src/config/env.js';
import { makeDeliveryReceipt, matchesHex, verificationAnswer } from '../src/config/deliveryVerification.js';
import { accountEmail, deliveryKinds, sendResendEmail } from '../src/services/resend.js';

async function main() {
  if (env.NODE_ENV !== 'production' || !env.DELIVERY_VERIFICATION_INBOX || !process.stdin.isTTY
    || process.argv.slice(2).join(' ') !== '--send-approved-test-emails') throw new Error('Verification requires explicit approval to send test mail');
  const batch = randomBytes(16).toString('hex');
  for (const kind of deliveryKinds) {
    const answer = verificationAnswer(batch, kind);
    const email = accountEmail(kind, kind === 'owner-recovery' ? '000000' : answer);
    await sendResendEmail(env.DELIVERY_VERIFICATION_INBOX, '[Delivery check] ' + email.subject,
      `${email.text}\n\nThis is a synthetic message. No account exists for this test. Inbox confirmation: ${answer}`,
      `smart-link-verification/${batch}/${kind}`);
    await new Promise(resolve => setTimeout(resolve, 1100));
  }
  const input = createInterface({ input: process.stdin, output: process.stdout });
  try {
    for (const kind of deliveryKinds) {
      const answer = (await input.question(`Enter the confirmation from the received ${kind} message: `)).trim();
      if (!matchesHex(answer, verificationAnswer(batch, kind))) throw new Error('Invalid inbox confirmation');
    }
    console.log('Set the following value in the production secret store and keep it out of Git.');
    console.log('DELIVERY_VERIFICATION_RECEIPT=' + makeDeliveryReceipt(batch));
  } finally { input.close(); }
}

main().catch(() => { console.error('Delivery verification failed. Check explicit approval, sender configuration and inbox confirmations.'); process.exitCode = 1; });
