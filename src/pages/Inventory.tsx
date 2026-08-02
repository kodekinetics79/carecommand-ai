import { Package, AlertCircle, Clock, RotateCcw, TrendingUp } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import { useState } from 'react';
import { useApiResource } from '../hooks/useApiResource';
import { mapInventoryItem, type ApiInventoryItem } from '../lib/apiAdapters';
import { apiRequest } from '../lib/api';
import { formatCurrency } from '../utils/formatters';
import { useSession } from '../hooks/useSession';

interface ApiBranchOption { id: string; name: string }

const statusConfig: Record<string, { label: string; badge: string; border: string; bg: string }> = {
  ok:       { label: 'In Stock',  badge: 'badge badge-emerald', border: 'border-[var(--b1)]',        bg: 'bg-[var(--s2)]' },
  low:      { label: 'Low Stock', badge: 'badge badge-amber',   border: 'border-[var(--b1)]',        bg: 'bg-[var(--amber-soft)]' },
  critical: { label: 'Critical',  badge: 'badge badge-red',     border: 'border-[var(--b1)]',        bg: 'bg-[var(--red-soft)]' },
  expiring: { label: 'Expiring',  badge: 'badge badge-amber',   border: 'border-[var(--b1)]',        bg: 'bg-[var(--amber-soft)]' },
};

export default function Inventory() {
  const { user } = useSession();
  const { data: stockItems, source, loading, error, reload } = useApiResource<ApiInventoryItem, ReturnType<typeof mapInventoryItem>>('/v1/inventory?limit=100', [], mapInventoryItem);
  const { data: branchOptions, error: branchError, reload: reloadBranches } = useApiResource<ApiBranchOption, ApiBranchOption>('/v1/branches?limit=100', [], row => row);
  const [reorderingId, setReorderingId] = useState<string | null>(null);
  const [policyDrafts, setPolicyDrafts] = useState<Record<string, number>>({});
  const [mutationMessage, setMutationMessage] = useState<string | null>(null);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const loadError = error;
  const canRestock = user?.permissions?.includes('inventory:write') === true;
  const canManage = user?.permissions?.includes('inventory:manage') === true;

  async function restock(id: string, currentStock: number, reorderLevel: number) {
    setReorderingId(id);
    setMutationMessage(null);
    setMutationError(null);
    try {
      const targetStock = Math.max(reorderLevel * 2, reorderLevel + 10, currentStock + 1);
      await apiRequest(`/v1/inventory/${id}`, { method: 'PATCH', body: JSON.stringify({ restockBy: Math.max(targetStock - currentStock, 1) }) });
      setMutationMessage('Restock recorded in the inventory ledger.');
      reload();
    } catch (requestError) {
      setMutationError(requestError instanceof Error ? requestError.message : 'Restock could not be recorded.');
    } finally {
      setReorderingId(null);
    }
  }

  async function restockAll() {
    const targets = stockItems.filter(item => item.status === 'critical' || item.status === 'low');
    if (targets.length === 0) return;
    setReorderingId('bulk');
    setMutationMessage(null);
    setMutationError(null);
    try {
      const results = await Promise.allSettled(targets.map(item => apiRequest(`/v1/inventory/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ restockBy: Math.max(Math.max(item.reorderLevel * 2, item.reorderLevel + 10, item.currentStock + 1) - item.currentStock, 1) }),
      })));
      const succeeded = results.filter(result => result.status === 'fulfilled').length;
      const failed = results.length - succeeded;
      if (succeeded) setMutationMessage(`${succeeded} restock ${succeeded === 1 ? 'entry was' : 'entries were'} recorded.`);
      if (failed) setMutationError(`${failed} restock ${failed === 1 ? 'entry' : 'entries'} could not be recorded. Review the remaining low-stock items and retry.`);
      reload();
    } finally {
      setReorderingId(null);
    }
  }

  async function updateReorderPolicy(id: string, currentLevel: number) {
    const reorderLevel = policyDrafts[id] ?? currentLevel;
    setReorderingId(`policy:${id}`);
    setMutationMessage(null);
    setMutationError(null);
    try {
      await apiRequest(`/v1/inventory/${id}`, { method: 'PATCH', body: JSON.stringify({ reorderLevel }) });
      setMutationMessage('Reorder threshold updated.');
      reload();
    } catch (requestError) {
      setMutationError(requestError instanceof Error ? requestError.message : 'Reorder threshold could not be updated.');
    } finally {
      setReorderingId(null);
    }
  }

  const criticalCount = stockItems.filter(i => i.status === 'critical' || i.status === 'low').length;
  const expiringCount = stockItems.filter(i => i.status === 'expiring').length;
  const totalValue = stockItems.reduce((sum, item) => sum + item.currentStock * item.unitCost, 0);
  const supplyRecommendations = stockItems
    .filter(item => item.status !== 'ok')
    .sort((left, right) => (left.status === 'critical' ? -1 : 0) - (right.status === 'critical' ? -1 : 0))
    .slice(0, 5);
  const inventoryCategories = [...new Set(stockItems.map(item => item.category))].sort();

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Inventory Intelligence"
        subtitle="Stock levels, expiry risk, reorder alerts, and rules-based supply recommendations across all branches."
        badge={loadError ? 'Live Data Error' : `${criticalCount + expiringCount} Alerts · ${source === 'live' ? 'Live DB' : 'Loading'}`}
        badgeColor="red"
        actions={
          canRestock && !loadError ? <button type="button" disabled={reorderingId === 'bulk'} onClick={() => void restockAll()} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition disabled:opacity-40">
            <RotateCcw className="w-4 h-4" /> {reorderingId === 'bulk' ? 'Recording…' : 'Record suggested restocks'}
          </button> : undefined
        }
      />

      {mutationMessage && <div className="rounded-2xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-700" role="status">{mutationMessage}</div>}
      {mutationError && <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">{mutationError}</div>}

      {loadError && (
        <div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700" role="alert">
          Inventory data is unavailable. No stock-health conclusions can be shown. <button type="button" className="font-semibold underline" onClick={reload}>Retry inventory</button>
        </div>
      )}
      {branchError && <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800" role="alert">Branch names are unavailable. <button type="button" className="font-semibold underline" onClick={reloadBranches}>Retry branches</button></div>}

      <div className="grid gap-3 grid-cols-2 sm:grid-cols-4">
        <StatCard title="Total Items Tracked" value={loadError || loading ? '—' : stockItems.length} subtitle={loadError ? 'Unavailable' : 'Across all branches'} icon={<Package className="w-4 h-4" />} accent="blue" />
        <StatCard title="Critical / Low Stock" value={loadError || loading ? '—' : criticalCount} subtitle={loadError ? 'Unavailable' : 'Needs restock review'} icon={<AlertCircle className="w-4 h-4" />} accent="red" />
        <StatCard title="Expiring Soon" value={loadError || loading ? '—' : expiringCount} subtitle={loadError ? 'Unavailable' : 'Within 30 days'} icon={<Clock className="w-4 h-4" />} accent="amber" />
        <StatCard title="Inventory Value" value={loadError || loading ? '—' : formatCurrency(totalValue)} subtitle={loadError ? 'Unavailable' : 'Current stock value'} icon={<TrendingUp className="w-4 h-4" />} accent="emerald" />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        {/* Inventory table */}
        <BentoCard title="Stock Level Dashboard" subtitle="All items across branches">
          <div className="space-y-2.5">
            {stockItems.map((item) => {
              const sc = statusConfig[item.status];
              const branch = branchOptions.find(b => b.id === item.branchId);
              const stockPct = Math.min(100, Math.round((item.currentStock / Math.max(item.reorderLevel * 2, 1)) * 100));
              const weeksLeft = Math.round(item.currentStock / Math.max(item.usagePerWeek, 0.1));
              return (
                <div key={item.id} className={`p-4 rounded-2xl border transition-all ${sc.border} ${sc.bg}`}>
                  <div className="flex items-start justify-between gap-3 mb-2">
                    <div>
                      <div className="flex items-center gap-2">
                        <p className="text-sm font-bold text-t1">{item.name}</p>
                        <span className={sc.badge}>{sc.label}</span>
                      </div>
                      <p className="text-[11px] text-t3 mt-0.5">{item.category} · {branch?.name.split(' ')[0] ?? (branchError ? 'Branch unavailable' : 'Branch loading')} · Supplier: {item.supplier}</p>
                    </div>
                    <div className="text-right shrink-0">
                      <p className="text-sm font-bold text-t1">{item.currentStock} {item.unit}</p>
                      <p className="text-[10px] text-t3">Reorder at {item.reorderLevel}</p>
                    </div>
                  </div>

                  <div className="mb-2">
                    <ProgressBar value={stockPct} color={item.status === 'critical' ? 'red' : item.status === 'low' ? 'amber' : item.status === 'expiring' ? 'amber' : 'emerald'} />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 text-[11px] text-t3">
                      <span>~{weeksLeft}w left</span>
                      {item.expiryDate && <span className={`font-semibold ${item.status === 'expiring' ? 'text-amber-v' : 'text-t3'}`}>Exp: {item.expiryDate}</span>}
                      <span>{formatCurrency(item.unitCost)}/unit</span>
                    </div>
                    {canRestock && (item.status === 'critical' || item.status === 'low') && (
                      <button type="button" disabled={reorderingId === item.id} onClick={() => void restock(item.id, item.currentStock, item.reorderLevel)} className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo bg-[var(--indigo-soft)] px-2.5 py-1 rounded-lg hover:bg-[var(--s3)] transition-colors disabled:opacity-40">
                        <RotateCcw className="w-3 h-3" /> {reorderingId === item.id ? 'Recording…' : 'Record restock'}
                      </button>
                    )}
                  </div>
                  {canManage && <div className="mt-3 flex items-center justify-end gap-2 border-t border-[var(--b1)] pt-3">
                    <label className="text-[10px] text-t3" htmlFor={`policy-${item.id}`}>Reorder threshold</label>
                    <input id={`policy-${item.id}`} aria-label={`Reorder threshold for ${item.name}`} type="number" min={0} value={policyDrafts[item.id] ?? item.reorderLevel} onChange={event => setPolicyDrafts(current => ({ ...current, [item.id]: Number(event.target.value) }))} className="w-20 rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-2 py-1 text-xs" />
                    <button type="button" disabled={reorderingId === `policy:${item.id}`} onClick={() => void updateReorderPolicy(item.id, item.reorderLevel)} className="text-[10px] font-semibold text-indigo disabled:opacity-40">{reorderingId === `policy:${item.id}` ? 'Saving…' : 'Update policy'}</button>
                  </div>}
                </div>
              );
            })}
          </div>
        </BentoCard>

        {/* Right sidebar */}
        <div className="space-y-4">
          <BentoCard title="Supply Threshold Recommendations" subtitle="Rules-based stock and expiry review" headerRight={<AlertCircle className="w-4 h-4 text-amber-v" />}>
            <div className="space-y-3">
              {!loadError && !loading && supplyRecommendations.length === 0 && <p className="text-xs text-t3">No live inventory issues require action.</p>}
              {(loadError || loading) && <p className="text-xs text-t3">Recommendations are unavailable until live inventory loads.</p>}
              {supplyRecommendations.map((rec) => (
                <div key={rec.id} className="p-3.5 rounded-xl border border-[var(--b1)] hover:border-[var(--b2)] hover:bg-[var(--s3)] transition-all">
                  <div className="flex items-start justify-between gap-2 mb-1.5">
                    <p className="text-xs font-bold text-t1 leading-tight">{rec.name} needs attention</p>
                    <span className={`badge shrink-0 ${rec.status === 'critical' ? 'badge-red' : 'badge-amber'}`}>{statusConfig[rec.status]?.label ?? rec.status}</span>
                  </div>
                  <p className="text-[11px] text-t3 mb-2">{rec.currentStock} {rec.unit} available; reorder level is {rec.reorderLevel}.</p>
                  {canRestock && (rec.status === 'critical' || rec.status === 'low') && <button type="button" disabled={reorderingId === rec.id} onClick={() => void restock(rec.id, rec.currentStock, rec.reorderLevel)} className="inline-flex items-center gap-1 text-xs font-semibold text-indigo hover:opacity-80 disabled:opacity-40">
                    <RotateCcw className="w-3 h-3" /> {reorderingId === rec.id ? 'Recording…' : 'Record restock'}
                  </button>}
                </div>
              ))}
            </div>
          </BentoCard>

          <BentoCard title="Category Breakdown" subtitle="Stock by category">
            <div className="space-y-2.5">
              {inventoryCategories.map(cat => {
                const catItems = stockItems.filter(i => i.category === cat);
                const catValue = catItems.reduce((s, i) => s + i.currentStock * i.unitCost, 0);
                const hasIssue = catItems.some(i => i.status !== 'ok');
                return (
                  <div key={cat} className="flex items-center justify-between gap-3 p-2.5 rounded-xl border border-[var(--b1)] hover:bg-[var(--s3)] transition-colors">
                    <div className="flex items-center gap-2">
                      {hasIssue && <AlertCircle className="w-3 h-3 text-amber-v shrink-0" />}
                      <p className="text-xs font-semibold text-t1">{cat}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-[10px] text-t3">{catItems.length} items</span>
                      <span className="text-xs font-bold text-t2">{formatCurrency(catValue)}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </BentoCard>
        </div>
      </div>
    </div>
  );
}
