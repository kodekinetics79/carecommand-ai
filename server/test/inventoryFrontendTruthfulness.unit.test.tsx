// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const apiMock = vi.hoisted(() => vi.fn());
const resourceMock = vi.hoisted(() => vi.fn());
const sessionMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/lib/api', () => ({ apiRequest: apiMock }));
vi.mock('../../src/hooks/useApiResource', () => ({ useApiResource: resourceMock }));
vi.mock('../../src/hooks/useSession', () => ({ useSession: sessionMock }));

import Inventory from '../../src/pages/Inventory';

const reloadInventory = vi.fn();
const reloadBranches = vi.fn();
const item = (id = 'item-1', status: 'low' | 'critical' = 'low') => ({
  id, branchId: 'branch-1', name: `Gloves ${id}`, category: 'PPE', currentStock: status === 'critical' ? 0 : 2,
  unit: 'box', reorderLevel: 5, expiryDate: undefined, unitCost: 4, usagePerWeek: 1, supplier: 'Supplier', status,
});

function resources(rows = [item()], inventoryError: string | null = null, branchError: string | null = null) {
  resourceMock.mockImplementation((path: string) => path.startsWith('/v1/inventory')
    ? { data: inventoryError ? [] : rows, source: inventoryError ? 'offline' : 'live', loading: false, error: inventoryError, reload: reloadInventory }
    : { data: branchError ? [] : [{ id: 'branch-1', name: 'North Clinic' }], source: branchError ? 'offline' : 'live', loading: false, error: branchError, reload: reloadBranches });
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Inventory frontend mutation and source truth', () => {
  it('lets Front Desk record a positive restock without sending an absolute stock mutation', async () => {
    resources();
    sessionMock.mockReturnValue({ user: { role: 'FRONT_DESK', permissions: ['inventory:read', 'inventory:write'] } });
    apiMock.mockResolvedValue({});
    render(<Inventory />);

    fireEvent.click(screen.getAllByRole('button', { name: 'Record restock' })[0]!);
    await waitFor(() => expect(apiMock).toHaveBeenCalled());
    const [, options] = apiMock.mock.calls[0]!;
    const body = JSON.parse(options.body as string) as Record<string, unknown>;
    expect(body).toEqual({ restockBy: 13 });
    expect(body).not.toHaveProperty('currentStock');
    expect(await screen.findByText(/Restock recorded in the inventory ledger/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Update policy' })).toBeNull();
  });

  it('reserves reorder-policy mutation for inventory managers', async () => {
    resources();
    sessionMock.mockReturnValue({ user: { role: 'MANAGER', permissions: ['inventory:read', 'inventory:write', 'inventory:manage'] } });
    apiMock.mockResolvedValue({});
    render(<Inventory />);
    fireEvent.change(screen.getByLabelText('Reorder threshold for Gloves item-1'), { target: { value: '8' } });
    fireEvent.click(screen.getByRole('button', { name: 'Update policy' }));
    await waitFor(() => expect(apiMock).toHaveBeenCalledWith('/v1/inventory/item-1', expect.objectContaining({ body: JSON.stringify({ reorderLevel: 8 }) })));
  });

  it('renders failed inventory and branch sources as unavailable with retry, never as healthy zero state', () => {
    resources([], 'Unable to load live data', 'Unable to load branches');
    sessionMock.mockReturnValue({ user: { role: 'MANAGER', permissions: ['inventory:read', 'inventory:write', 'inventory:manage'] } });
    render(<Inventory />);
    expect(screen.getByText(/No stock-health conclusions can be shown/i)).toBeTruthy();
    expect(screen.getAllByText('—')).toHaveLength(4);
    expect(screen.getByRole('button', { name: 'Retry inventory' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Retry branches' })).toBeTruthy();
    expect(screen.queryByText(/No live inventory issues require action/i)).toBeNull();
    expect(screen.getByText(/Recommendations are unavailable/i)).toBeTruthy();
  });

  it('reports partial bulk failures and reloads successful ledger state', async () => {
    resources([item('item-1', 'low'), item('item-2', 'critical')]);
    sessionMock.mockReturnValue({ user: { role: 'FRONT_DESK', permissions: ['inventory:read', 'inventory:write'] } });
    apiMock.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('conflict'));
    render(<Inventory />);
    fireEvent.click(screen.getByRole('button', { name: 'Record suggested restocks' }));
    expect(await screen.findByText(/1 restock entry was recorded/i)).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toMatch(/1 restock entry could not be recorded/i);
    expect(reloadInventory).toHaveBeenCalled();
  });

  it('contains no supplier-order or AI automation success claim', () => {
    const source = readFileSync(join(process.cwd(), 'src/pages/Inventory.tsx'), 'utf8');
    for (const forbidden of ['Place All Reorders', 'Ordering…', 'Reorder now', 'AI Supply Recommendations', 'Automated intelligence']) {
      expect(source).not.toContain(forbidden);
    }
  });
});
