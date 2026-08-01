import { useEffect, useState } from 'react';
import { X, MessageSquare, PhoneCall, CalendarPlus, Users, Clock3, Ban } from 'lucide-react';
import OpportunityDetailPanel from './OpportunityDetailPanel';
import ConfirmationModal from '../workflow/ConfirmationModal';
import { opportunityService, type Opportunity } from '../../lib/opportunityService';

type CtaTone = 'indigo' | 'amber' | 'red';
interface Cta { id: string; label: string; icon: typeof MessageSquare; tone: CtaTone; confirm: { title: string; message: string }; route: string }

function ctasFor(o: Opportunity): Cta[] {
  const out: Cta[] = [];
  if (o.category === 'inactive-patients' || o.category === 'reputation') out.push({ id: 'recovery', label: 'Open Campaign Workspace', icon: MessageSquare, tone: 'indigo', route: '/campaigner', confirm: { title: 'Open campaign workspace?', message: 'This only opens the governed campaign workspace. It does not create, approve, or send outreach.' } });
  if (o.category === 'front-desk') out.push({ id: 'callback', label: 'Open Receptionist Queue', icon: PhoneCall, tone: 'indigo', route: '/ai-receptionist', confirm: { title: 'Open receptionist queue?', message: 'This only opens the receptionist workflow. It does not assign or contact anyone.' } });
  if (o.category === 'no-show' || o.category === 'scheduling') out.push({ id: 'fill', label: 'Open Scheduling', icon: CalendarPlus, tone: 'indigo', route: '/scheduling', confirm: { title: 'Open scheduling?', message: 'This only opens scheduling. It does not book, reschedule, or send outreach.' } });
  return out;
}

export default function OpportunityActionDrawer({ opportunity, onClose, onChanged, onNavigate }: {
  opportunity: Opportunity; onClose: () => void; onChanged: (o: Opportunity) => void; onNavigate: (route: string) => void;
}) {
  const [confirm, setConfirm] = useState<Cta | null>(null);
  const [reasonAction, setReasonAction] = useState<{ kind: 'dismiss' | 'defer' } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape' && !confirm && !reasonAction) onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, confirm, reasonAction]);

  const ctas = ctasFor(opportunity);

  return (
    <div className="fixed inset-0 z-50 flex justify-end" role="dialog" aria-modal="true" aria-label={opportunity.title}>
      <button type="button" aria-label="Close panel" title="Close panel" onClick={onClose} className="absolute inset-0 bg-black/40 backdrop-blur-sm animate-fade-in" />
      <div className="relative w-full max-w-lg glass-surface h-full overflow-y-auto animate-fade-up flex flex-col">
        <header className="sticky top-0 z-10 flex items-start justify-between gap-3 px-5 py-4 border-b border-[var(--b1)] glass-surface-head">
          <div className="min-w-0">
            <p className="text-[10px] font-bold uppercase tracking-wider text-t3">{opportunity.category.replace(/-/g, ' ')} · {opportunity.branch}</p>
            <h2 className="text-base font-bold text-t1 leading-tight mt-0.5">{opportunity.title}</h2>
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="text-t3 hover:text-t1 shrink-0"><X className="w-5 h-5" /></button>
        </header>

        <div className="p-5 flex-1">
          <OpportunityDetailPanel opportunity={opportunity} />
        </div>

        <footer className="p-5 border-t border-[var(--b1)] bg-[var(--s1)] space-y-2">
          {ctas.map(c => {
            const Icon = c.icon;
            const cls = c.tone === 'amber' ? 'border border-[rgba(217,119,6,0.3)] text-amber-v hover:bg-amber-soft' : 'bg-[var(--indigo)] text-white hover:opacity-90';
            return (
              <button key={c.id} type="button" onClick={() => setConfirm(c)} className={`w-full inline-flex items-center justify-center gap-1.5 rounded-xl px-4 py-2.5 text-sm font-semibold transition ${cls}`}>
                <Icon className="w-4 h-4" /> {c.label}
              </button>
            );
          })}
          <button type="button" onClick={() => onNavigate('/patients')} className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-[var(--b1)] px-4 py-2.5 text-sm font-semibold text-t2 hover:bg-[var(--s2)] transition">
            <Users className="w-4 h-4" /> Open Patient List
          </button>
          <div className="grid grid-cols-2 gap-2 pt-1">
            <SmallBtn icon={Clock3} label="Defer" onClick={() => setReasonAction({ kind: 'defer' })} />
            <SmallBtn icon={Ban} label="Dismiss" onClick={() => setReasonAction({ kind: 'dismiss' })} />
          </div>
        </footer>
      </div>

      {confirm && (
        <ConfirmationModal
          title={confirm.confirm.title} message={confirm.confirm.message} confirmLabel={confirm.label} tone={confirm.tone}
          onClose={() => setConfirm(null)}
          onConfirm={async () => {
            onNavigate(confirm.route);
          }}
        />
      )}
      {reasonAction && (
        <ConfirmationModal
          title={reasonAction.kind === 'dismiss' ? 'Dismiss opportunity?' : 'Defer opportunity?'}
          message={reasonAction.kind === 'dismiss' ? 'This removes the opportunity from the active queue. A reason is recorded in the audit trail.' : 'This removes the opportunity from the active queue without promising an automatic return. A reason is recorded in the audit trail.'}
          confirmLabel={reasonAction.kind === 'dismiss' ? 'Dismiss' : 'Defer'} tone={reasonAction.kind === 'dismiss' ? 'red' : 'amber'} requireReason
          onClose={() => setReasonAction(null)}
          onConfirm={async reason => {
            const updated = await opportunityService.setStatus(
              opportunity.id,
              reasonAction.kind === 'dismiss' ? 'dismissed' : 'deferred',
              opportunity.updatedAt,
              reason,
            );
            onChanged(updated);
          }}
        />
      )}
    </div>
  );
}

function SmallBtn({ icon: Icon, label, onClick }: { icon: typeof Clock3; label: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="inline-flex flex-col items-center gap-1 rounded-lg border border-[var(--b1)] py-2 text-[11px] font-semibold text-t2 hover:bg-[var(--s2)] transition">
      <Icon className="w-4 h-4" /> {label}
    </button>
  );
}
