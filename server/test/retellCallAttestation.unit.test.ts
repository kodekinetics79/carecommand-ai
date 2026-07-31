import 'dotenv/config';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env';
import { findRetellCallsByMetadata } from '../lib/retell';

const original = { apiKey: env.RETELL_API_KEY, fromNumber: env.RETELL_FROM_NUMBER };

beforeEach(() => {
  env.RETELL_API_KEY = 'real_retell_attestation_test_key';
  env.RETELL_FROM_NUMBER = '+15550000001';
});

afterEach(() => {
  vi.unstubAllGlobals();
  env.RETELL_API_KEY = original.apiKey;
  env.RETELL_FROM_NUMBER = original.fromNumber;
});

describe('minimum-necessary Retell call attestation', () => {
  it('filters by exact intent metadata and returns only operational attestation fields', async () => {
    const fetchMock = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ items: [{
      call_id: 'provider-call-1', agent_id: 'agent-1', agent_version: 7,
      call_status: 'ended', end_timestamp: 1_785_000_000_000,
      disconnection_reason: 'agent_hangup',
      metadata: { carecommand_intent_id: 'intent-1', carecommand_intent_hmac: 'signed' },
      transcript: 'must never escape the provider adapter',
      recording_url: 'https://provider.invalid/recording',
    }] }), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await findRetellCallsByMetadata('carecommand_intent_id', 'intent-1');

    expect(result).toEqual({
      ok: true, mock: false, calls: [{
        callId: 'provider-call-1', agentId: 'agent-1', agentVersion: 7,
        callStatus: 'ended', endTimestamp: 1_785_000_000_000,
        disconnectionReason: 'agent_hangup',
        metadata: { carecommand_intent_id: 'intent-1', carecommand_intent_hmac: 'signed' },
      }],
    });
    const request = fetchMock.mock.calls[0];
    expect(request[0]).toBe(`${env.RETELL_BASE_URL}/v3/list-calls`);
    expect(JSON.parse(String(request[1]?.body))).toEqual({
      filter_criteria: { metadata: [{ key: 'carecommand_intent_id', type: 'string', value: 'intent-1' }] },
      sort_order: 'descending', limit: 2, include_total: false,
    });
  });

  it('fails closed on malformed provider identity or status', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ items: [{
      call_id: 'provider-call-1', agent_id: 'agent-1', agent_version: 7,
      call_status: 'mystery', metadata: {},
    }] }), { status: 200, headers: { 'content-type': 'application/json' } })));

    await expect(findRetellCallsByMetadata('carecommand_intent_id', 'intent-1')).resolves.toEqual({
      ok: false, error: 'retell_invalid_response', mock: false,
    });
  });

  it('never fabricates provider attestation in mock mode', async () => {
    env.RETELL_API_KEY = 'mock_retell_attestation';
    const fetchMock = vi.fn<typeof fetch>();
    vi.stubGlobal('fetch', fetchMock);

    await expect(findRetellCallsByMetadata('carecommand_intent_id', 'intent-1')).resolves.toEqual({
      ok: false, error: 'provider_attestation_unavailable_in_mock', mock: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
