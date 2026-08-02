import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Clock, Package, PackagePlus, TrendingUp } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ProgressBar from '../components/ui/ProgressBar';
import { useApiResource } from '../hooks/useApiResource';
import { mapInventoryItem, type ApiInventoryItem } from '../lib/apiAdapters';
import { apiRequest } from '../lib/api';
import { formatRecordedAmount } from '../utils/recordedAmounts';

interface ApiBranchOption { id: string; name: string }
const mapBranch = (row: ApiBranchOption) => row;
const priority = ['expired', 'critical', 'low', 'expiring', 'ok'];
const statusConfig: Record<string, { label: string; badge: string; bg: string; bar: 'red' | 'amber' | 'emerald' }> = {
  ok: { label: 'In stock', badge: 'badge badge-emerald', bg: 'bg-[var(--s2)]', bar: 'emerald' },
  low: { label: 'Low stock', badge: 'badge badge-amber', bg: 'bg-[var(--amber-soft)]', bar: 'amber' },
  critical: { label: 'Out of stock', badge: 'badge badge-red', bg: 'bg-[var(--red-soft)]', bar: 'red' },
  expiring: { label: 'Expiring', badge: 'badge badge-amber', bg: 'bg-[var(--amber-soft)]', bar: 'amber' },
  expired: { label: 'Expired', badge: 'badge badge-red', bg: 'bg-[var(--red-soft)]', bar: 'red' },
};

export default function Inventory() {
  const { data: items, source, loading, error, reload } = useApiResource<ApiInventoryItem, ReturnType<typeof mapInventoryItem>>('/v1/inventory?limit=100', [], mapInventoryItem);
  const { data: branches } = useApiResource<ApiBranchOption, ApiBranchOption>('/v1/branches?limit=100', [], mapBranch);
  const [receivingId, setReceivingId] = useState<string | null>(null);
  const [quantity, setQuantity] = useState('');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const firstControlRef = useRef<HTMLInputElement | null>(null);
  const returnFocusRef = useRef<HTMLButtonElement | null>(null);
  const receivingItem = items.find(item => item.id === receivingId) ?? null;

  const closeDialog = useCallback(() => {
    if (saving) return;
    setReceivingId(null);
    setActionError(null);
    window.setTimeout(() => returnFocusRef.current?.focus(), 0);
  }, [saving]);

  useEffect(() => {
    if (!receivingItem) return;
    firstControlRef.current?.focus();
    function keydown(event: KeyboardEvent) {
      if (event.key === 'Escape') { event.preventDefault(); closeDialog(); return; }
      if (event.key !== 'Tab' || !dialogRef.current) return;
      const controls = [...dialogRef.current.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), textarea:not([disabled])')];
      const first = controls[0]; const last = controls.at(-1);
      if (!first || !last) return;
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    }
    document.addEventListener('keydown', keydown);
    return () => document.removeEventListener('keydown', keydown);
  }, [closeDialog, receivingItem]);

  async function recordReceipt() {
    if (!receivingItem) return;
    const received = Number(quantity);
    if (!Number.isInteger(received) || received < 1 || reason.trim().length < 3) {
      setActionError('Enter a whole-number quantity and a reason of at least 3 characters.'); return;
    }
    setSaving(true); setActionError(null);
    try {
      await apiRequest(`/v1/inventory/${receivingItem.id}`, { method: 'PATCH', body: JSON.stringify({ restockBy: received, expectedUpdatedAt: receivingItem.updatedAt, reason: reason.trim() }) });
      setReceivingId(null); reload(); window.setTimeout(() => returnFocusRef.current?.focus(), 0);
    } catch (caught) { setActionError(caught instanceof Error ? caught.message : 'The receipt could not be recorded.'); }
    finally { setSaving(false); }
  }

  const lowCount = items.filter(item => item.status === 'critical' || item.status === 'low').length;
  const expiryCount = items.filter(item => item.status === 'expired' || item.status === 'expiring').length;
  const totalValue = items.reduce((sum, item) => sum + item.currentStock * item.unitCost, 0);
  const alerts = items.filter(item => item.status !== 'ok').sort((a, b) => priority.indexOf(a.status) - priority.indexOf(b.status)).slice(0, 5);

  return <>
    <div inert={receivingItem ? true : undefined} aria-hidden={receivingItem ? true : undefined} className={`space-y-6 pb-8 ${receivingItem ? 'pointer-events-none select-none' : ''}`}>
      <PageHeader title="Inventory" subtitle="Recorded stock, expiry dates, and deterministic threshold alerts for the authorized records below." badge={error ? 'Data unavailable' : loading ? 'Loading' : source === 'live' ? `${lowCount + expiryCount} recorded alerts` : 'No live data'} badgeColor={error ? 'red' : 'blue'} />
      {error && <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">Inventory records could not be loaded. No totals or empty-state conclusion should be inferred.</div>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard title="Records loaded" value={loading || error ? '—' : items.length} subtitle="Current authorized response" icon={<Package className="w-4 h-4" />} accent="blue" />
        <StatCard title="Low / out of stock" value={loading || error ? '—' : lowCount} subtitle="Recorded threshold rule" icon={<AlertCircle className="w-4 h-4" />} accent="red" />
        <StatCard title="Expired / expiring" value={loading || error ? '—' : expiryCount} subtitle="Branch-local date rule" icon={<Clock className="w-4 h-4" />} accent="amber" />
        <StatCard title="Recorded stock value" value={loading || error ? '—' : formatRecordedAmount(totalValue)} subtitle="Unit-cost currency is not stored" icon={<TrendingUp className="w-4 h-4" />} accent="emerald" />
      </div>
      <div className="grid gap-4 xl:grid-cols-[1fr_340px]">
        <BentoCard title="Stock records" subtitle="No supplier order is placed from this screen"><div className="space-y-3">
          {!loading && !error && items.length === 0 && <p className="rounded-xl border border-dashed border-[var(--b2)] p-5 text-sm text-t3">No inventory records are available in the current authorized scope.</p>}
          {items.map(item => { const status = statusConfig[item.status]; const pct = item.reorderLevel > 0 ? Math.min(100, Math.round(item.currentStock / (item.reorderLevel * 2) * 100)) : item.currentStock > 0 ? 100 : 0; return <div key={item.id} className={`rounded-2xl border border-[var(--b1)] p-4 ${status.bg}`}>
            <div className="flex items-start justify-between gap-3"><div><div className="flex flex-wrap items-center gap-2"><p className="text-sm font-bold text-t1">{item.name}</p><span className={status.badge}>{status.label}</span></div><p className="mt-1 text-[11px] text-t3">{item.category} · {branches.find(branch => branch.id === item.branchId)?.name ?? 'Authorized branch'} · Supplier record: {item.supplier}</p></div><div className="text-right"><p className="text-sm font-bold text-t1">{item.currentStock} {item.unit}</p><p className="text-[10px] text-t3">{item.reorderLevel ? `Alert at ${item.reorderLevel}` : 'Threshold not set'}</p></div></div>
            <div className="my-2"><ProgressBar value={pct} color={status.bar} /></div><div className="flex flex-wrap items-center justify-between gap-3 text-[11px] text-t3"><span>{item.usagePerWeek > 0 ? `~${Math.round(item.currentStock / item.usagePerWeek)} weeks at recorded usage` : 'Weeks remaining unavailable'}</span>{item.expiryDate && <span>Expiry: {item.expiryDate} ({item.branchTimezone})</span>}<span>{formatRecordedAmount(item.unitCost)} / unit</span><button type="button" onClick={event => { returnFocusRef.current = event.currentTarget; setReceivingId(item.id); setQuantity(''); setReason(''); setActionError(null); }} className="inline-flex items-center gap-1 rounded-lg bg-[var(--indigo-soft)] px-2.5 py-1 font-semibold text-indigo"><PackagePlus className="w-3 h-3" /> Record stock receipt</button></div>
          </div>; })}
        </div></BentoCard>
        <BentoCard title="Threshold alerts" subtitle="Rules only — not AI or supplier automation"><div className="space-y-3">{!loading && !error && alerts.length === 0 && <p className="text-xs text-t3">No loaded record is below threshold, expired, or expiring within 30 branch-local days.</p>}{alerts.map(item => <div key={item.id} className="rounded-xl border border-[var(--b1)] p-3"><div className="flex justify-between gap-2"><p className="text-xs font-bold text-t1">{item.name}</p><span className={statusConfig[item.status].badge}>{statusConfig[item.status].label}</span></div><p className="mt-1 text-[11px] text-t3">Review the recorded facts and supplier process before acting.</p></div>)}</div></BentoCard>
      </div>
    </div>
    {receivingItem && <div role="dialog" aria-modal="true" aria-labelledby="receipt-title" className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"><div ref={dialogRef} className="w-full max-w-md rounded-2xl border border-[var(--b1)] bg-[var(--s1)] p-5 shadow-xl"><h2 id="receipt-title" className="text-lg font-bold text-t1">Record stock receipt</h2><p className="mt-1 text-sm text-t3">This adds received units to {receivingItem.name}. It does not place or confirm a supplier order.</p><label className="mt-4 block text-xs font-semibold text-t2">Quantity received<input ref={firstControlRef} inputMode="numeric" value={quantity} onChange={event => setQuantity(event.target.value)} className="mt-1 w-full rounded-xl border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1" /></label><label className="mt-3 block text-xs font-semibold text-t2">Reason / receipt reference<textarea value={reason} onChange={event => setReason(event.target.value)} className="mt-1 min-h-20 w-full rounded-xl border border-[var(--b1)] bg-[var(--s1)] px-3 py-2 text-sm text-t1" /></label>{actionError && <p role="alert" className="mt-3 text-xs text-red-v">{actionError}</p>}<div className="mt-4 flex justify-end gap-2"><button type="button" disabled={saving} onClick={closeDialog} className="rounded-xl border border-[var(--b1)] px-4 py-2 text-sm font-semibold text-t2">Cancel</button><button type="button" disabled={saving} onClick={() => void recordReceipt()} className="rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white disabled:opacity-50">{saving ? 'Recording…' : 'Record receipt'}</button></div></div></div>}
  </>;
}
