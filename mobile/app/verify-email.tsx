import { useState } from 'react';
import { useRouter } from 'expo-router';
import { useAccountLinkToken } from '../src/features/auth/account-link';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { AuthScreen, Button, Field, Notice } from '../src/components/ui';
import { request } from '../src/services/api';

const schema = z.object({ token: z.string().min(40, 'Enter a valid verification token.').max(256).regex(/^[A-Za-z0-9_-]+$/, 'Enter a valid verification token.') });
export default function VerifyEmail() {
  const linkToken = useAccountLinkToken(); const router = useRouter();
  const [error, setError] = useState(''); const [message, setMessage] = useState('');
  const form = useForm({ resolver: zodResolver(schema), defaultValues: { token: linkToken } });
  const submit = form.handleSubmit(async ({ token }) => { setError(''); try { const result = await request<{ invitationDelivery: string }>('/auth/verify-email', { body: { token } }); form.reset({ token: '' }); setMessage(result.invitationDelivery === 'private_outbox' ? 'Email verified. A new development activation invitation is in the private outbox; no email was sent.' : result.invitationDelivery === 'unavailable' ? 'Email verified, but delivery of the replacement activation invitation is unavailable.' : result.invitationDelivery === 'pending' ? 'Email verified. Check your inbox for the activation invitation.' : 'Email verified successfully.'); } catch { setError('This verification link is invalid, expired or the email is already in use.'); } });
  return <AuthScreen title="Verify email" description="Confirm the new email address with the one-time verification token." back={false}><Notice>{error}</Notice><Notice success>{message}</Notice>{message ? <Button onPress={() => router.replace('/')}>Continue</Button> : <><Field control={form.control} name="token" label="Verification token" placeholder="Paste verification token" password autoComplete="off" editable={!form.formState.isSubmitting} /><Button loading={form.formState.isSubmitting} onPress={() => { void submit(); }}>Verify email</Button></>}</AuthScreen>;
}
