import { z } from 'zod';
export const organizationSlug = z.string().trim().toLowerCase().min(2, 'Enter your organization code.').max(80).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Use the organization code provided by your ISP.');
export const email = z.string().trim().toLowerCase().pipe(z.email('Enter a valid email address.').max(254));
export const password = z.string().min(12, 'Use at least 12 characters.').max(128, 'Use no more than 128 characters.');
export const loginSchema = z.object({ organizationSlug, email, password: z.string().min(1, 'Enter your password.').max(1024) });
export const forgotSchema = z.object({ organizationSlug, email });
export const setupSchema = z.object({ token: z.string().trim().min(1, 'Enter the token from your account link.').max(512), password: z.string().min(8, 'Use at least 8 characters.').max(128), confirm: z.string() }).refine((v) => v.password === v.confirm, { path: ['confirm'], message: 'Passwords must match.' });

