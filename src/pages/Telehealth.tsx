import { Video, CheckCircle2, Clock, CalendarDays, Users, LoaderCircle } from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import StatCard from '../components/ui/StatCard';
import BentoCard from '../components/ui/BentoCard';
import { useNavigate } from 'react-router';
import { useApiResource } from '../hooks/useApiResource';
import { mapTelehealthSession, type ApiTelehealthSession, type TelehealthSession } from '../lib/apiAdapters';
import { formatCurrency } from '../utils/formatters';

const statusConfig: Record<ApiTelehealthSession['status'], { label: string; dot: string; bg: string }> = {
  CONFIRMED: { label: 'Confirmed', dot: 'bg-emerald-500', bg: 'badge badge-emerald' },
  RISKY: { label: 'Needs attention', dot: 'bg-amber-400', bg: 'badge badge-amber' },
  ARRIVED: { label: 'Arrived', dot: 'bg-blue-500', bg: 'badge badge-blue' },
  NO_SHOW: { label: 'No show', dot: 'bg-red-500', bg: 'badge badge-red' },
  CANCELED: { label: 'Canceled', dot: 'bg-slate-400', bg: 'badge badge-blue' },
  COMPLETED: { label: 'Completed', dot: 'bg-emerald-500', bg: 'badge badge-emerald' },
  WAITLIST: { label: 'Waitlist', dot: 'bg-violet-500', bg: 'badge badge-violet' },
};

export default function Telehealth() {
  const navigate = useNavigate();
  const { data: sessions, source, loading, error: loadError, metadata, hasMore, loadingMore, loadMore } = useApiResource<ApiTelehealthSession, TelehealthSession>(
    '/v1/telehealth/sessions?limit=100',
    [],
    mapTelehealthSession,
  );
  const totalCount = ((metadata?.meta as { totalCount?: number } | undefined)?.totalCount) ?? sessions.length;
  const canRenderData = !loading && (!loadError || source === 'live');

  const intakeComplete = sessions.filter(s => s.intakeComplete).length;
  const confirmedCount = sessions.filter(s => s.status === 'CONFIRMED').length;
  const hasFinancialValues = sessions.some(session => session.value !== null);
  const totalValue = sessions.reduce((sum, session) => sum + (session.value ?? 0), 0);
  const intakePercent = sessions.length > 0 ? Math.round((intakeComplete / sessions.length) * 100) : 0;

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Virtual Visit Booking"
        subtitle="Today's clinic-local virtual appointment schedule and linked intake status. Video sessions are not hosted by this application."
        badge={loadError ? 'Live Data Error' : loading ? 'Loading live records' : `Showing ${sessions.length} of ${totalCount} today`}
        badgeColor="blue"
        actions={
          <button type="button" onClick={() => navigate('/scheduling')} className="inline-flex items-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2 text-sm font-semibold text-white hover:bg-[var(--indigo-mid)] transition">
            <Video className="w-4 h-4" /> Schedule virtual visit
          </button>
        }
      />

      {loadError && (
        <div role="alert" className="rounded-2xl border border-[rgba(220,38,38,0.18)] bg-red-soft px-4 py-3 text-xs font-semibold text-red-v">
          Virtual appointment records could not be loaded from the live API: {loadError}
        </div>
      )}

      {loading && !loadError && (
        <div role="status" aria-live="polite" className="flex items-center gap-2 rounded-2xl border border-[var(--b1)] bg-[var(--s2)] px-4 py-3 text-sm text-t2">
          <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" /> Loading virtual appointment records…
        </div>
      )}

      {canRenderData && <div className={`grid gap-3 grid-cols-2 ${hasFinancialValues ? 'sm:grid-cols-4' : 'sm:grid-cols-3'}`}>
        <StatCard title="Virtual Appointments" value={totalCount} subtitle="All matching clinic-day records" icon={<Video className="w-4 h-4" />} accent="blue" />
        <StatCard title="Confirmed" value={confirmedCount} subtitle="Loaded page only" icon={<CheckCircle2 className="w-4 h-4" />} accent="emerald" />
        <StatCard title="Approved Intake" value={`${intakePercent}%`} subtitle="Loaded page · dedicated packets" icon={<Users className="w-4 h-4" />} accent="violet" />
        {hasFinancialValues && <StatCard title="Scheduled Value" value={formatCurrency(totalValue)} subtitle="Loaded page · not collected revenue" icon={<CalendarDays className="w-4 h-4" />} accent="amber" />}
      </div>}

      {canRenderData && <div className="grid gap-4 xl:grid-cols-[1fr_360px]">
        {/* Session queue */}
          <BentoCard title="Virtual Appointment Queue" subtitle={`Showing ${sessions.length} of ${totalCount} · today in each branch's clinic timezone`}>
            <div className="space-y-3">
            {sessions.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-[var(--b1)] bg-[var(--s2)] px-4 py-6 text-center text-sm text-t3">
                No virtual appointments are scheduled for today in the selected clinic scope.
              </div>
            ) : sessions.map((session) => {
              const sc = statusConfig[session.status];
              return (
                <div key={session.id} className={`p-4 rounded-2xl border transition-all hover:bg-[var(--s3)] ${
                  session.status === 'CONFIRMED' ? 'border-[var(--b1)] bg-[var(--emerald-soft)]' : 'border-[var(--b1)]'
                }`}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div className="w-9 h-9 rounded-full bg-gradient-to-br from-blue-400 to-violet-500 flex items-center justify-center text-white text-[10px] font-bold shrink-0">
                        {session.initials}
                      </div>
                      <div>
                        <p className="text-sm font-bold text-t1">{session.patient}</p>
                        <p className="text-[11px] text-t3">{session.service}</p>
                        <div className="flex items-center gap-2 mt-1">
                          <Clock className="w-3 h-3 text-t3" />
                          <span className="text-[11px] text-t3">{session.time} {session.timezoneLabel} · {session.provider ?? 'No provider recorded'}</span>
                        </div>
                      </div>
                    </div>
                    <div className="flex flex-col items-end gap-2 shrink-0">
                      <span className={`inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full ${sc.bg}`}>
                        <span className={`w-1.5 h-1.5 rounded-full ${sc.dot}`} />
                        {sc.label}
                      </span>
                      {session.value !== null && <span className="text-xs font-bold text-t2">{formatCurrency(session.value)}</span>}
                    </div>
                  </div>

                  <div className="mt-3 flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      {session.intakeComplete
                        ? <span className="flex items-center gap-1 text-[10px] font-semibold text-emerald-v"><CheckCircle2 className="w-3 h-3" /> Intake complete</span>
                        : <span className="flex items-center gap-1 text-[10px] font-semibold text-amber-v"><Clock className="w-3 h-3" /> Intake: {session.intakeStatus.replaceAll('_', ' ')}</span>
                      }
                    </div>
                    <span className="text-[10px] text-t3">{session.capabilities.reason}</span>
                  </div>
                </div>
              );
            })}
            </div>
            {hasMore && (
              <button type="button" disabled={loadingMore} onClick={() => void loadMore()} className="mt-4 w-full rounded-xl border border-[var(--b1)] px-4 py-2 text-xs font-bold text-indigo hover:bg-[var(--s3)] disabled:opacity-50">
                {loadingMore ? 'Loading more appointments…' : 'Load more appointments'}
              </button>
            )}
          </BentoCard>

        <div className="space-y-4">
          {/* Workflow */}
          <BentoCard title="Virtual Visit Readiness" subtitle="Current repository capabilities">
            <div className="space-y-2.5">
              {[
                { step: 1, title: 'Pre-visit intake', desc: 'Dedicated packet status is linked when an intake exists.', color: 'bg-blue-500' },
                { step: 2, title: 'Video appointment', desc: 'Scheduling is available; no video room or session-note provider is configured.', color: 'bg-violet-500' },
                { step: 3, title: 'Follow-up', desc: 'Use separately configured messaging workflows; this page does not dispatch them.', color: 'bg-emerald-500' },
              ].map((item) => (
                <div key={item.step} className="flex items-start gap-3 p-3 rounded-xl border border-[var(--b1)] hover:bg-[var(--s3)] transition-colors">
                  <div className={`w-6 h-6 rounded-full ${item.color} flex items-center justify-center text-white text-[10px] font-bold shrink-0`}>{item.step}</div>
                  <div>
                    <p className="text-xs font-bold text-t1">{item.title}</p>
                    <p className="text-[11px] text-t3 mt-0.5">{item.desc}</p>
                  </div>
                </div>
              ))}
            </div>
          </BentoCard>

        </div>
      </div>}
    </div>
  );
}
