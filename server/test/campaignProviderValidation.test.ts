import 'dotenv/config';

import { afterEach, describe, expect, it } from 'vitest';
import { env } from '../config/env';
import { channelStatus, isValidEmail, providerModeFor } from '../lib/campaigns';

const original = {
  NODE_ENV: env.NODE_ENV,
  PUBLIC_API_URL: env.PUBLIC_API_URL,
  TWILIO_ACCOUNT_SID: env.TWILIO_ACCOUNT_SID,
  TWILIO_AUTH_TOKEN: env.TWILIO_AUTH_TOKEN,
  TWILIO_FROM_NUMBER: env.TWILIO_FROM_NUMBER,
  RETELL_API_KEY: env.RETELL_API_KEY,
  RETELL_FROM_NUMBER: env.RETELL_FROM_NUMBER,
};

afterEach(() => Object.assign(env, original));

describe('governed campaign provider validation', () => {
  it.each([
    '.leading@example.com', 'trailing.@example.com', 'two..dots@example.com',
    'user@-example.com', 'user@example-.com', 'user@example.com.',
    'user@example..com', 'user@localhost', 'two@@example.com',
  ])('rejects malformed email %s', email => {
    expect(isValidEmail(email)).toBe(false);
  });

  it.each(['valid@example.com', 'first.last+tag@sub.example.com'])('accepts valid email %s', email => {
    expect(isValidEmail(email)).toBe(true);
  });

  it('treats whitespace-only Twilio tuples and malformed From numbers as unconfigured', () => {
    Object.assign(env, {
      NODE_ENV: 'development', PUBLIC_API_URL: 'https://api.example.com',
      TWILIO_ACCOUNT_SID: '   ', TWILIO_AUTH_TOKEN: '\t', TWILIO_FROM_NUMBER: '\n',
    });
    expect(channelStatus('sms')).toMatchObject({ configured: false, setupRequired: true });
    Object.assign(env, { TWILIO_ACCOUNT_SID: 'ACreal', TWILIO_AUTH_TOKEN: 'secret', TWILIO_FROM_NUMBER: '555-0100' });
    expect(channelStatus('sms').missing).toContain('TWILIO_FROM_NUMBER');
  });

  it('requires nonblank Retell credentials and an E.164 From number', () => {
    Object.assign(env, { RETELL_API_KEY: '  ', RETELL_FROM_NUMBER: 'not-e164' });
    expect(channelStatus('voice')).toMatchObject({ configured: false, setupRequired: true });
    expect(channelStatus('voice').missing).toEqual(expect.arrayContaining(['RETELL_API_KEY', 'RETELL_FROM_NUMBER']));
  });

  it('uses the canonical provider mode for mock, live SMS, and unwired voice configurations', () => {
    Object.assign(env, {
      NODE_ENV: 'development', PUBLIC_API_URL: 'https://api.carecommand.test.invalid',
      TWILIO_ACCOUNT_SID: 'mock_campaign', TWILIO_AUTH_TOKEN: 'mock_auth', TWILIO_FROM_NUMBER: '+15550001111',
    });
    expect(providerModeFor('sms')).toBe('mock_dev');

    Object.assign(env, {
      TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
      TWILIO_AUTH_TOKEN: 'non_mock_auth_token',
    });
    expect(providerModeFor('sms')).toBe('live_supported');

    Object.assign(env, { RETELL_API_KEY: 'configured_but_not_a_campaign_sender', RETELL_FROM_NUMBER: '+15550002222' });
    expect(providerModeFor('voice')).toBe('configured_pending_provider');
  });
});
