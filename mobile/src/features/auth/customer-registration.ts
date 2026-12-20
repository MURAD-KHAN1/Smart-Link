import type { ApiRequest } from './types';

type Assignment = { id: string; packageId: string; packageName: string };
type CustomerDetails = { name: string; phone: string; email?: string; city?: string; installationDate?: string; notes?: string; initialPassword?: string };
export type CustomerResult = {
  customerId: string;
  status: 'INVITED' | 'ACTIVE';
  delivery: 'pending' | 'private_outbox' | 'unavailable' | 'not_applicable';
  subscription?: Assignment | null;
};

/** One request commits both records. A failed optional photo never loses the saved customer ID. */
export async function registerCustomer(api: ApiRequest, details: CustomerDetails, initialSubscription?: { packageId: string; activationAt: string }, photo?: string | null) {
  const customer = await api<CustomerResult>('/auth/customers', {
    body: { ...details, ...(initialSubscription ? { initialSubscription } : {}) },
  });
  let assignmentNotice = '';
  let subscription = customer.subscription;
  if (initialSubscription && subscription?.packageId !== initialSubscription.packageId) {
    try {
      // Older API versions may omit the assignment from the creation response.
      const saved = await api<{ subscription: Assignment | null }>('/auth/customers/' + customer.customerId + '/subscription');
      subscription = saved.subscription;
      if (subscription?.packageId !== initialSubscription.packageId) {
        assignmentNotice = 'The customer was saved. Open their profile to check the subscription and assign the selected package.';
      }
    } catch {
      assignmentNotice = 'The customer was saved, but the subscription could not be verified. Retry from their profile.';
    }
  }
  let photoError = '';
  if (photo) {
    try { await api('/auth/customers/' + customer.customerId + '/photo', { body: { image: photo } }); }
    catch {
      photoError = 'The customer was saved. The photo could not be uploaded. Retry from the customer profile.';
    }
  }
  return { customer: { ...customer, ...(subscription !== undefined ? { subscription } : {}) }, assignmentNotice, photoError };
}
