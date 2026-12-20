import { useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { AuthScreen, AppLink, Button, ErrorText, Field, Notice } from '../src/components/ui';
import { forgotSchema } from '../src/features/auth/validation';
import { request } from '../src/services/api';

export default function ForgotPasswordScreen() {
  const [error, setError] = useState('');
  const [sent, setSent] = useState(false);
  const form = useForm({ resolver: zodResolver(forgotSchema), defaultValues: { organizationSlug: '', email: '' } });
  const submit = form.handleSubmit(async (values) => {
    setError('');
    try { await request('/auth/forgot-password', { body: values }); setSent(true); }
    catch (e) { setError(ErrorText(e)); }
  });
  return <AuthScreen title="Reset your password" description="Use your organization code and email to request a reset link. If your account has only a phone number, ask your ISP for a one-time recovery code."><Notice>{error}</Notice>{sent ? <Notice success>If an eligible account exists, reset instructions will be delivered through your ISP's configured delivery channel. Check your inbox or contact your ISP.</Notice> : <><Field control={form.control} name="organizationSlug" label="Organization code" placeholder="your-isp" editable={!form.formState.isSubmitting} /><Field control={form.control} name="email" label="Email address" placeholder="you@example.com" keyboardType="email-address" autoComplete="email" editable={!form.formState.isSubmitting} /><Button loading={form.formState.isSubmitting} onPress={() => { void submit(); }}>Request reset link</Button></>}<AppLink href="/reset-password">I already have a reset token</AppLink></AuthScreen>;
}

