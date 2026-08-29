import { useCallback, useState } from 'react';
import { AlertTriangle, Check, Plus, Tag, X } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import ResourceSection from '../components/ui/ResourceSection';
import { useResource } from '../hooks/useResource';
import { apiRequest } from '../lib/api';
import { describeFailure } from '../lib/resourceState';
import { formatCurrency } from '../utils/formatters';

/**
 * Service pricing.
 *
 * The product could capture a charge and had no way to set one. Booking copies
 * `ServiceCatalogItem.defaultAppointmentValue` onto the appointment, but the
 * catalog was reachable only through the API — no screen in the app called
 * /v1/services at all. So a real clinic's every visit booked at the column
 * default of 0, and "Booked value by service" rendered each delivered service
 * line as $0, which reads as a measurement rather than as a missing price.
 *
 * This is the missing last mile: the one place a clinic states what its work is
 * worth. An unpriced service is called out rather than shown as free, because
 * that is the state that silently zeroes the revenue figures downstream.
 */

interface ServiceItem {
  id: string;
  name: string;
  category: string;
  defaultDurationMinutes: number;
  /** Null means "no price set" — visits book at 0 and the revenue mix reads $0. */
  defaultAppointmentValue: number | null;
  active: boolean;
}

const loadServices = (signal: AbortSignal) => apiRequest<ServiceItem[]>('/v1/services', { signal });

const BLANK = { name: '', category: 'general', defaultDurationMinutes: 30, price: '' };

export default function ServicePricing() {
  const { state, reload } = useResource<ServiceItem[]>(loadServices);
  const [draft, setDraft] = useState(BLANK);
  const [editing, setEditing] = useState<{ id: string; price: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = useCallback(async (action: () => Promise<unknown>, success: string) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      await action();
      setNotice(success);
      reload();
    } catch (failure) {
      setError(describeFailure(failure).message);
    } finally {
      setBusy(false);
    }
  }, [reload]);

  /** An empty price field means "no price", not "free". */
  function parsePrice(raw: string): number | null {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Service Pricing"
        subtitle="What each service is worth. Booking copies this price onto the appointment, and every revenue figure downstream is built from it."
      />

      {(error || notice) && (
        <p role={error ? 'alert' : 'status'} className={`text-xs font-semibold ${error ? 'text-red-v' : 'text-indigo'}`}>
          {error ?? notice}
        </p>
      )}

      <ResourceSection
        label="Service catalog"
        state={state}
        onRetry={reload}
        lines={4}
        empty={{
          icon: <Tag className="w-5 h-5" />,
          title: 'No services defined yet',
          description: 'The catalog loaded successfully and holds no services. Add one below to start pricing the work this clinic does.',
        }}
      >
        {services => {
          const priced = services.filter(s => s.defaultAppointmentValue !== null);
          const unpriced = services.filter(s => s.defaultAppointmentValue === null && s.active);
          return (
            <div className="space-y-6">
              <div className="grid gap-3 grid-cols-2 sm:grid-cols-3">
                <StatCard title="Services" value={services.length} subtitle="In the catalog" icon={<Tag className="w-4 h-4" />} accent="blue" />
                <StatCard title="Priced" value={priced.length} subtitle="Carry a value onto bookings" icon={<Check className="w-4 h-4" />} accent="emerald" />
                <StatCard
                  title="Unpriced"
                  value={unpriced.length}
                  subtitle={unpriced.length === 0 ? 'Every active service has a price' : 'These book at zero value'}
                  icon={<AlertTriangle className="w-4 h-4" />}
                  accent={unpriced.length > 0 ? 'amber' : 'emerald'}
                />
              </div>

              {unpriced.length > 0 && (
                <div role="alert" className="rounded-2xl border border-[rgba(217,119,6,0.2)] bg-[var(--amber-soft)] px-4 py-3 text-xs text-t2">
                  <strong className="text-t1">{unpriced.length} active service{unpriced.length === 1 ? '' : 's'} {unpriced.length === 1 ? 'has' : 'have'} no price.</strong>{' '}
                  Appointments booked against {unpriced.length === 1 ? 'it' : 'them'} record a value of zero, and they will contribute nothing to booked value or the service mix on Revenue.
                </div>
              )}

              <BentoCard title="Catalog" subtitle="Price is copied onto an appointment when it is booked, and is not restated afterwards">
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-[var(--b1)]">
                        {['Service', 'Category', 'Duration', 'Price', 'Status', ''].map(h => (
                          <th key={h} scope="col" className="text-left py-2 px-3 text-[10px] font-bold uppercase tracking-widest text-t3 whitespace-nowrap">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--b0)]">
                      {services.map(service => (
                        <tr key={service.id} className="hover:bg-[var(--s3)] transition-colors">
                          <th scope="row" className="py-3 px-3 text-left text-xs font-bold text-t1">{service.name}</th>
                          <td className="py-3 px-3 text-xs text-t3">{service.category}</td>
                          <td className="py-3 px-3 text-xs text-t2 tabular-nums">{service.defaultDurationMinutes} min</td>
                          <td className="py-3 px-3">
                            {editing?.id === service.id ? (
                              <input
                                type="number" min={0} step="0.01" autoFocus
                                aria-label={`Price for ${service.name}`}
                                value={editing.price}
                                onChange={e => setEditing({ id: service.id, price: e.target.value })}
                                className="w-28 rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-2 py-1 text-xs text-t1"
                              />
                            ) : service.defaultAppointmentValue === null ? (
                              <span className="text-xs font-semibold text-amber-v">No price set</span>
                            ) : (
                              <span className="text-xs font-bold text-t1 tabular-nums">{formatCurrency(service.defaultAppointmentValue)}</span>
                            )}
                          </td>
                          <td className="py-3 px-3">
                            <span className={`badge ${service.active ? 'badge-emerald' : 'badge-blue'}`}>{service.active ? 'Active' : 'Inactive'}</span>
                          </td>
                          <td className="py-3 px-3 text-right whitespace-nowrap">
                            {editing?.id === service.id ? (
                              <div className="flex items-center gap-1.5 justify-end">
                                <button
                                  type="button" disabled={busy}
                                  onClick={() => void run(
                                    () => apiRequest(`/v1/services/${service.id}`, {
                                      method: 'PATCH',
                                      headers: { 'content-type': 'application/json' },
                                      body: JSON.stringify({ defaultAppointmentValue: parsePrice(editing.price) }),
                                    }).finally(() => setEditing(null)),
                                    `Price updated for ${service.name}.`,
                                  )}
                                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--indigo)] px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                                >
                                  <Check className="w-3 h-3" /> Save
                                </button>
                                <button type="button" onClick={() => setEditing(null)} className="inline-flex items-center gap-1 rounded-lg border border-[var(--b1)] px-2.5 py-1 text-[11px] font-semibold text-t2">
                                  <X className="w-3 h-3" /> Cancel
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setEditing({ id: service.id, price: service.defaultAppointmentValue === null ? '' : String(service.defaultAppointmentValue) })}
                                className="rounded-lg border border-[var(--b1)] px-2.5 py-1 text-[11px] font-semibold text-t1 hover:bg-[var(--s2)] transition"
                              >
                                {service.defaultAppointmentValue === null ? 'Set price' : 'Edit price'}
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </BentoCard>

              <BentoCard title="Add a service" subtitle="Leave the price blank if it is not known yet — it will be flagged rather than treated as free">
                <form
                  className="grid gap-3 sm:grid-cols-5 items-end"
                  onSubmit={e => {
                    e.preventDefault();
                    void run(
                      () => apiRequest('/v1/services', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json' },
                        body: JSON.stringify({
                          name: draft.name.trim(),
                          category: draft.category.trim() || 'general',
                          defaultDurationMinutes: draft.defaultDurationMinutes,
                          defaultAppointmentValue: parsePrice(draft.price),
                        }),
                      }).then(() => setDraft(BLANK)),
                      'Service added.',
                    );
                  }}
                >
                  <label className="text-xs font-semibold text-t2 sm:col-span-2">
                    Name
                    <input
                      required minLength={2} value={draft.name}
                      onChange={e => setDraft({ ...draft, name: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-1.5 text-sm text-t1"
                    />
                  </label>
                  <label className="text-xs font-semibold text-t2">
                    Category
                    <input
                      value={draft.category}
                      onChange={e => setDraft({ ...draft, category: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-1.5 text-sm text-t1"
                    />
                  </label>
                  <label className="text-xs font-semibold text-t2">
                    Duration (min)
                    <input
                      type="number" min={5} max={480} value={draft.defaultDurationMinutes}
                      onChange={e => setDraft({ ...draft, defaultDurationMinutes: Number(e.target.value) })}
                      className="mt-1 w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-1.5 text-sm text-t1"
                    />
                  </label>
                  <label className="text-xs font-semibold text-t2">
                    Price (optional)
                    <input
                      type="number" min={0} step="0.01" value={draft.price} placeholder="Not set"
                      onChange={e => setDraft({ ...draft, price: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-[var(--b1)] bg-[var(--s1)] px-3 py-1.5 text-sm text-t1"
                    />
                  </label>
                  <button
                    type="submit" disabled={busy || draft.name.trim().length < 2}
                    className="sm:col-span-5 sm:w-auto inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:opacity-90 transition disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <Plus className="w-4 h-4" /> Add service
                  </button>
                </form>
              </BentoCard>
            </div>
          );
        }}
      </ResourceSection>
    </div>
  );
}
