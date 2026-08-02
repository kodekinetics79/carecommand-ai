import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { mapInventoryItem, type ApiInventoryItem } from '../../src/lib/apiAdapters';
import { integrationFingerprint, isCurrentIntegrationProbe } from '../modules/control-plane/routes';

const item = (expiryStatus: ApiInventoryItem['expiryStatus']): ApiInventoryItem => ({
  id: 'item', branchId: 'branch', name: 'Synthetic', category: 'supply', currentStock: 5,
  unit: 'box', reorderLevel: 2, expiryDate: '2026-08-02', expiryStatus,
  branchTimezone: 'America/Los_Angeles', unitCost: '1.00', usagePerWeek: 1,
  supplier: 'Synthetic', updatedAt: '2026-08-01T00:00:00.000Z',
});

describe('M18 truth and accessibility contracts', () => {
  it('uses server-derived branch-calendar expiry rather than browser time', () => {
    expect(mapInventoryItem(item('expired')).status).toBe('expired');
    expect(mapInventoryItem(item('expiring')).status).toBe('expiring');
    expect(mapInventoryItem(item('current')).status).toBe('ok');
  });

  it('invalidates provider evidence after credential, mode, status, or version changes', () => {
    const base = { tenantId: 'tenant', provider: 'stripe', mode: 'sandbox', configured: true,
      payment: { id: 'connection', status: 'connected', mode: 'sandbox', updatedAt: new Date('2026-08-01T00:00:00Z') }, environment: ['stripe', 'secret-a'] };
    const fingerprint = integrationFingerprint(base);
    expect(integrationFingerprint({ ...base, environment: ['stripe', 'secret-b'] })).not.toBe(fingerprint);
    expect(integrationFingerprint({ ...base, mode: 'live' })).not.toBe(fingerprint);
    expect(integrationFingerprint({ ...base, payment: { ...base.payment, status: 'error', updatedAt: new Date('2026-08-01T00:01:00Z') } })).not.toBe(fingerprint);
  });

  it('accepts only fresh, mode-matched, configuration-bound provider probes', () => {
    const now = new Date('2026-08-02T12:00:00.000Z');
    const base = { provider: 'stripe', operation: 'test-connection', status: 'success', providerMode: 'sandbox',
      responseSummary: { configurationFingerprint: 'fingerprint-a' }, createdAt: new Date('2026-08-02T11:55:00.000Z') };
    const expected = { provider: 'stripe', mode: 'sandbox', configurationFingerprint: 'fingerprint-a', now };
    expect(isCurrentIntegrationProbe(base, expected)).toBe(true);
    expect(isCurrentIntegrationProbe({ ...base, providerMode: 'live' }, expected)).toBe(false);
    expect(isCurrentIntegrationProbe({ ...base, responseSummary: { configurationFingerprint: 'fingerprint-b' } }, expected)).toBe(false);
    expect(isCurrentIntegrationProbe({ ...base, createdAt: new Date('2026-08-02T11:44:59.999Z') }, expected)).toBe(false);
    expect(isCurrentIntegrationProbe({ ...base, createdAt: new Date('2026-08-02T12:00:00.001Z') }, expected)).toBe(false);
  });

  it('keeps inventory receipt and integration copy truthful and governed', async () => {
    const [inventory, integrations, controlPlane] = await Promise.all([
      readFile(new URL('../../src/pages/Inventory.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../../src/pages/Integrations.tsx', import.meta.url), 'utf8'),
      readFile(new URL('../modules/control-plane/routes.ts', import.meta.url), 'utf8'),
    ]);
    expect(inventory).toContain('does not place or confirm a supplier order');
    expect(inventory).toContain("event.key === 'Escape'");
    expect(inventory).toContain("event.key !== 'Tab'");
    expect(inventory).toContain('inert={receivingItem ? true : undefined}');
    expect(inventory).toContain('returnFocusRef.current?.focus()');
    expect(integrations).not.toMatch(/Healthy connections|Live Active|Sandbox Active|Test connection/);
    expect(controlPlane).toContain('INTEGRATION_PROBE_MAX_AGE_MS');
    expect(controlPlane).toContain('configurationFingerprint');
    expect(controlPlane).toContain('isCurrentIntegrationProbe');
  });
});
