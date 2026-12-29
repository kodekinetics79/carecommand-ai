import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ClinicPaymentSettings from './ClinicPaymentSettings';

const api = vi.hoisted(() => ({
  paymentSettings: vi.fn(),
  savePaymentSettings: vi.fn(),
  disablePaymentSettings: vi.fn(),
  startSupport: vi.fn(),
}));
vi.mock('../../lib/platformAdmin', () => ({
  platformAdmin: api,
  apiAddress: (path: string) => `https://api.example.test${path}`,
}));

const notSetUp = {
  active: null,
  stripe: { secretKeySet: false, webhookSecretSet: false },
  link: { displayName: null, url: null },
  webhookPath: '/v1/revenue-protection/webhooks/stripe/clinic-1',
};
const stripeOn = { ...notSetUp, active: 'stripe', stripe: { secretKeySet: true, webhookSecretSet: true } };

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.paymentSettings.mockResolvedValue(notSetUp);
});

const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('clinic payment settings panel', () => {
  it('shows what is set and the clinic’s webhook address, with empty secret fields', async () => {
    api.paymentSettings.mockResolvedValue(stripeOn);
    render(<ClinicPaymentSettings tid="clinic-1" canManage />);

    expect(await screen.findByText('https://api.example.test/v1/revenue-protection/webhooks/stripe/clinic-1')).toBeInTheDocument();
    expect(screen.getByText('Secret key: set · webhook signing secret: set')).toBeInTheDocument();
    expect(screen.getByText(/checkout\.session\.async_payment_succeeded, checkout\.session\.async_payment_failed/)).toBeInTheDocument();
    expect(screen.getByLabelText('Stripe secret key')).toHaveValue('');
    expect(screen.getByLabelText('Webhook signing secret')).toHaveValue('');
    expect(screen.getByLabelText('Stripe secret key')).toHaveAttribute('type', 'password');
    expect(screen.getByLabelText('Webhook signing secret')).toHaveAttribute('type', 'password');
  });

  it('saves Stripe keys, then clears them from the page', async () => {
    api.savePaymentSettings.mockResolvedValue(stripeOn);
    const onChanged = vi.fn();
    render(<ClinicPaymentSettings tid="clinic-1" canManage onChanged={onChanged} />);
    await screen.findByLabelText('Stripe secret key');

    type('Stripe secret key', 'sk_test_abc');
    type('Webhook signing secret', 'whsec_abc');
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(api.savePaymentSettings).toHaveBeenCalledWith('clinic-1', { provider: 'stripe', secretKey: 'sk_test_abc', webhookSecret: 'whsec_abc' });
    expect(screen.getByLabelText('Stripe secret key')).toHaveValue('');
    expect(screen.getByLabelText('Webhook signing secret')).toHaveValue('');
    expect(screen.getByText('Taking payments with Stripe')).toBeInTheDocument();
  });

  it('saves a payment link under the provider’s name', async () => {
    api.savePaymentSettings.mockResolvedValue({ ...notSetUp, active: 'link', link: { displayName: 'Square', url: 'https://pay.example.test/clinic' } });
    render(<ClinicPaymentSettings tid="clinic-1" canManage />);
    fireEvent.click(await screen.findByLabelText('Payment link'));

    type('Provider name', 'Square');
    type('Link address', 'https://pay.example.test/clinic');
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));

    await screen.findByText('Taking payments by link with Square');
    expect(api.savePaymentSettings).toHaveBeenCalledWith('clinic-1', { provider: 'link', displayName: 'Square', url: 'https://pay.example.test/clinic' });
    expect(screen.getByText(/does not fill in the amount/)).toBeInTheDocument();
  });

  it('turns payments off', async () => {
    api.paymentSettings.mockResolvedValue(stripeOn);
    api.disablePaymentSettings.mockResolvedValue({ ...stripeOn, active: null });
    render(<ClinicPaymentSettings tid="clinic-1" canManage />);

    fireEvent.click(await screen.findByRole('button', { name: 'Turn off payments' }));

    await screen.findByText('Payments are not set up');
    expect(api.disablePaymentSettings).toHaveBeenCalledWith('clinic-1');
  });

  it('shows the server’s support session message and opens one with a reason', async () => {
    api.paymentSettings.mockRejectedValueOnce(new Error('Open a support session for this clinic first.'));
    api.startSupport.mockResolvedValue({});
    render(<ClinicPaymentSettings tid="clinic-1" canManage />);

    expect(await screen.findByText('Open a support session for this clinic first.')).toBeInTheDocument();
    expect(screen.queryByLabelText('Stripe secret key')).not.toBeInTheDocument();
    type('Reason for access', 'setting up payments');
    fireEvent.click(screen.getByRole('button', { name: 'Open support session' }));

    await screen.findByLabelText('Stripe secret key');
    expect(api.startSupport).toHaveBeenCalledWith('clinic-1', 'setting up payments', 60);
  });

  it('keeps the typed values when the server refuses them', async () => {
    api.savePaymentSettings.mockRejectedValue(new Error('Enter a Stripe secret key (starts with sk_ or rk_)'));
    render(<ClinicPaymentSettings tid="clinic-1" canManage />);
    await screen.findByLabelText('Stripe secret key');

    type('Stripe secret key', 'pk_test_wrong');
    type('Webhook signing secret', 'whsec_abc');
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('starts with sk_ or rk_');
    expect(screen.getByLabelText('Stripe secret key')).toHaveValue('pk_test_wrong');
  });

  it('offers nothing to a role that cannot manage', () => {
    const { container } = render(<ClinicPaymentSettings tid="clinic-1" canManage={false} />);
    expect(container).toBeEmptyDOMElement();
    expect(api.paymentSettings).not.toHaveBeenCalled();
  });
});
