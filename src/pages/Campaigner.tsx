import { useEffect, useMemo, useState } from 'react';
import { useLocation } from 'react-router';
import {
  AlertTriangle, CheckCircle2, ClipboardCheck, PauseCircle, Play, RefreshCw,
  Send, ShieldCheck, Sparkles, Square, Users,
} from 'lucide-react';
import PageHeader from '../components/ui/PageHeader';
import BentoCard from '../components/ui/BentoCard';
import {
  CAMPAIGN_STATUS_META,
  crmApi,
  type AudiencePreview,
  type AudienceType,
  type Campaign,
  type CampaignType,
  type LaunchResult,
  type ProviderReadiness,
} from '../lib/crm';

type Goal = {
  id: string;
  title: string;
  description: string;
  campaignType: CampaignType;
  audienceType: AudienceType;
};

const GOALS: Goal[] = [
  {
    id: 'inactive', title: 'Reactivate inactive patients',
    description: 'Build the governed inactive-patient audience.',
    campaignType: 'inactive_patient_reactivation', audienceType: 'inactive_patients',
  },
  {
    id: 'no-show', title: 'No-show recovery',
    description: 'Follow up with patients whose appointment was recorded as a no-show.',
    campaignType: 'no_show_recovery', audienceType: 'no_show_recovery',
  },
  {
    id: 'requests', title: 'Appointment request follow-up',
    description: 'Follow up on pending or incomplete appointment requests.',
    campaignType: 'appointment_request_followup', audienceType: 'appointment_request_followup',
  },
  {
    id: 'reviews', title: 'Request a review',
    description: 'Ask eligible patients with a completed visit for feedback.',
    campaignType: 'review_request', audienceType: 'review_request',
  },
];

const FILTERS = ['ALL', 'DRAFT', 'APPROVAL_REQUIRED', 'SCHEDULED', 'ACTIVE', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED'] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The request could not be completed.';
}

function providerLabel(provider: ProviderReadiness | null): string {
  if (!provider) return 'Provider status unknown';
  const mode = provider.providerMode.sms;
  if (mode === 'live_supported') return 'SMS provider ready';
  if (mode === 'mock_dev') return 'Development mock only';
  if (mode === 'configured_pending_provider') return 'SMS provider pending verification';
  return 'SMS setup required';
}

function actionLabel(action: string, pending: string | null): string {
  if (pending === action) return `${action === 'generate_draft' ? 'Generating' : action === 'approve' ? 'Approving' : action === 'launch' ? 'Launching' : action === 'pause' ? 'Pausing' : 'Cancelling'}…`;
  if (action === 'generate_draft') return 'Generate reviewed draft';
  if (action === 'approve') return 'Approve current revision';
  if (action === 'launch') return 'Launch SMS campaign';
  if (action === 'pause') return 'Pause campaign';
  if (action === 'cancel') return 'Cancel campaign';
  return action;
}

export default function Campaigner() {
  const location = useLocation();
  const clinicRadarContext = (location.state as { title?: string; branchName?: string; recommendedAction?: string } | null) ?? null;
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);
  const [provider, setProvider] = useState<ProviderReadiness | null>(null);
  const [selected, setSelected] = useState<Campaign | null>(null);
  const [previewState, setPreviewState] = useState<{ campaignId: string; evidence: AudiencePreview } | null>(null);
  const [receipt, setReceipt] = useState<LaunchResult | null>(null);
  const [selectedGoal, setSelectedGoal] = useState(GOALS[0].id);
  const [campaignName, setCampaignName] = useState('');
  const [filter, setFilter] = useState<(typeof FILTERS)[number]>('ALL');
  const [pending, setPending] = useState<string | null>('load');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const goal = GOALS.find(item => item.id === selectedGoal) ?? GOALS[0];
  const providerLaunchReady = provider?.supportedChannels.includes('sms') === true;
  const selectedChannelSupported = selected?.channel === 'sms';
  const canCreateCampaign = provider?.permissions?.canCreateCampaign === true;
  const preview = selected && previewState?.campaignId === selected.id ? previewState.evidence : null;

  async function loadAll(preferredId?: string) {
    const id = preferredId ?? selected?.id;
    if (id) setPreviewState(null);
    const [campaignRows, readiness] = await Promise.all([crmApi.listCampaigns(), crmApi.providerStatus()]);
    setCampaigns(campaignRows);
    setProvider(readiness);
    if (id) {
      const current = await crmApi.getCampaign(id);
      setSelected(current);
      if (current.audienceType && current.channel === 'sms') {
        const evidence = await crmApi.previewAudience(current.audienceType as AudienceType, 'sms');
        setPreviewState({ campaignId: current.id, evidence });
      }
    }
  }

  useEffect(() => {
    let current = true;
    Promise.all([crmApi.listCampaigns(), crmApi.providerStatus()])
      .then(([campaignRows, readiness]) => {
        if (!current) return;
        setCampaigns(campaignRows);
        setProvider(readiness);
      })
      .catch(cause => {
        if (current) setError(`Campaign data is unavailable: ${errorMessage(cause)} No campaign state or metric is inferred.`);
      })
      .finally(() => { if (current) setPending(null); });
    return () => { current = false; };
  }, []);

  async function recoverAfterFailure(cause: unknown, preferredId?: string) {
    setError(errorMessage(cause));
    setNotice(null);
    try {
      await loadAll(preferredId);
    } catch (readCause) {
      setError(`${errorMessage(cause)} Current server state could not be re-read: ${errorMessage(readCause)}`);
    }
  }

  async function createDraft() {
    if (!canCreateCampaign) {
      setError('Your role is not authorized to create campaigns.');
      return;
    }
    const name = campaignName.trim();
    if (name.length < 2) {
      setError('Enter a campaign name with at least two characters.');
      return;
    }
    setPending('create');
    setError(null);
    setNotice(null);
    setReceipt(null);
    setPreviewState(null);
    setSelected(null);
    let createdId: string | undefined;
    try {
      const created = await crmApi.createCampaign({
        name, campaignType: goal.campaignType, audienceType: goal.audienceType, channel: 'sms',
      });
      createdId = created.id;
      setSelected(created);
      await crmApi.generateDraft(created.id);
      const [current, audience, campaignRows] = await Promise.all([
        crmApi.getCampaign(created.id),
        crmApi.previewAudience(goal.audienceType, 'sms'),
        crmApi.listCampaigns(),
      ]);
      setSelected(current);
      setPreviewState({ campaignId: current.id, evidence: audience });
      setCampaigns(campaignRows);
      setCampaignName('');
      setNotice('Draft generated. Review the current content and consent-gated audience before approval.');
    } catch (cause) {
      await recoverAfterFailure(cause, createdId);
    } finally {
      setPending(null);
    }
  }

  async function openCampaign(id: string) {
    setPending(`open:${id}`);
    setError(null);
    setNotice(null);
    setReceipt(null);
    setPreviewState(null);
    try {
      const current = await crmApi.getCampaign(id);
      setSelected(current);
      if (current.audienceType && current.channel === 'sms') {
        const evidence = await crmApi.previewAudience(current.audienceType as AudienceType, 'sms');
        setPreviewState({ campaignId: current.id, evidence });
      }
    } catch (cause) {
      await recoverAfterFailure(cause, id);
    } finally {
      setPending(null);
    }
  }

  async function mutate(action: 'generate_draft' | 'approve' | 'launch' | 'pause' | 'cancel') {
    if (!selected || !selected.allowedActions.includes(action)) return;
    if (action === 'launch' || action === 'cancel') {
      const providerMode = selected.channel && provider
        ? provider.providerMode[selected.channel as keyof ProviderReadiness['providerMode']] ?? 'unknown'
        : 'unknown';
      const audienceSummary = preview
        ? `Audience preview: ${preview.total} candidates; ${preview.eligible} eligible; ${preview.suppressed} suppressed; ${preview.missingContact} missing contact.`
        : `Audience preview: unavailable. Recorded campaign audience size: ${selected.audienceSize}.`;
      const confirmed = window.confirm([
        `${action === 'launch' ? 'Launch' : 'Cancel'} campaign “${selected.name}”?`,
        audienceSummary,
        `Approved revision: ${selected.approvedRevision ?? 'none'}.`,
        `Provider mode: ${providerMode}.`,
        action === 'launch'
          ? 'The server will re-check consent, suppression, approval, quiet hours, and provider readiness.'
          : 'Cancellation is terminal and prevents future campaign execution.',
      ].join('\n'));
      if (!confirmed) return;
    }
    setPending(action);
    setError(null);
    setNotice(null);
    setReceipt(null);
    try {
      if (action === 'generate_draft') await crmApi.generateDraft(selected.id);
      if (action === 'approve') await crmApi.approve(selected.id);
      if (action === 'launch') setReceipt(await crmApi.launch(selected.id));
      if (action === 'pause') await crmApi.pause(selected.id);
      if (action === 'cancel') await crmApi.cancel(selected.id);
      await loadAll(selected.id);
      setNotice(action === 'approve'
        ? 'The current content revision is approved. Launch remains a separate operator action.'
        : action === 'launch'
          ? 'Launch completed. Delivery counts below are the server receipt, not delivery or conversion estimates.'
          : `Campaign ${action.replace('_', ' ')} completed.`);
    } catch (cause) {
      await recoverAfterFailure(cause, selected.id);
    } finally {
      setPending(null);
    }
  }

  const filteredCampaigns = useMemo(
    () => (campaigns ?? []).filter(campaign => filter === 'ALL' || campaign.status === filter),
    [campaigns, filter],
  );
  const activeCount = campaigns?.filter(campaign => campaign.status === 'ACTIVE').length;
  const deliveryTotal = selected?.deliveryCounts
    ? Object.values(selected.deliveryCounts).reduce((sum, count) => sum + count, 0)
    : null;

  return (
    <div className="space-y-6 pb-8">
      <PageHeader
        title="Campaigner"
        subtitle="Governed SMS outreach with consent gating, human approval, and server-authoritative lifecycle controls."
        badge={campaigns === null ? 'Status unavailable' : `${activeCount ?? 0} running`}
        badgeColor={campaigns === null ? 'red' : 'emerald'}
      />

      <div aria-live="polite" className="space-y-2">
        {error && <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}
        {notice && <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800">{notice}</div>}
      </div>

      <div className="grid gap-4 md:grid-cols-3">
        <BentoCard title="Executable channel" subtitle="Current backend contract">
          <div className="flex items-center gap-3">
            <Send className="h-5 w-5 text-indigo" aria-hidden="true" />
            <div><p className="font-semibold text-t1">SMS only</p><p className="text-xs text-t3">Email, voice, WhatsApp, and push are not offered for campaign launch.</p></div>
          </div>
        </BentoCard>
        <BentoCard title="Provider readiness" subtitle="Server-reported">
          <p className={`font-semibold ${providerLaunchReady ? 'text-emerald-v' : 'text-amber-v'}`}>{providerLabel(provider)}</p>
          {!providerLaunchReady && provider && <p className="mt-1 text-xs text-t3">Launch is blocked until SMS readiness is reported by the server.</p>}
          {provider === null && pending !== 'load' && <button type="button" className="mt-2 text-xs font-semibold text-indigo" onClick={() => void loadAll()}>Retry provider status</button>}
        </BentoCard>
        <BentoCard title="Recorded evidence" subtitle="Selected campaign only">
          <p className="font-semibold text-t1">{deliveryTotal === null ? 'Unavailable' : deliveryTotal}</p>
          <p className="text-xs text-t3">{deliveryTotal === null ? 'Open a campaign to load delivery counts.' : 'Delivery records; not bookings, revenue, opens, or conversions.'}</p>
        </BentoCard>
      </div>

      <BentoCard title="Create a governed draft" subtitle="Creation never approves or launches">
        {clinicRadarContext && (
          <div className="mb-4 rounded-xl border border-[var(--b2)] bg-[var(--indigo-soft)] px-3 py-2 text-xs text-t2">
            <span className="font-semibold">Non-authoritative ClinicRadar context:</span>{' '}
            {[clinicRadarContext.title, clinicRadarContext.branchName, clinicRadarContext.recommendedAction].filter(Boolean).join(' · ')}
            <span className="mt-1 block text-t3">This context does not select recipients, grant consent, approve content, or authorize launch.</span>
          </div>
        )}
        <fieldset disabled={pending !== null || !canCreateCampaign} className="space-y-4">
          <legend className="sr-only">Campaign objective</legend>
          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
            {GOALS.map(item => (
              <label key={item.id} className={`cursor-pointer rounded-xl border p-3 focus-within:outline-none focus-within:ring-2 focus-within:ring-indigo focus-within:ring-offset-2 ${selectedGoal === item.id ? 'border-indigo bg-[var(--indigo-soft)]' : 'border-[var(--b1)]'}`}>
                <input className="sr-only" type="radio" name="campaign-goal" value={item.id} checked={selectedGoal === item.id} onChange={() => setSelectedGoal(item.id)} />
                <span className="block text-sm font-semibold text-t1">{item.title}</span>
                <span className="mt-1 block text-xs text-t3">{item.description}</span>
              </label>
            ))}
          </div>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <label className="flex-1 text-xs font-semibold text-t2">
              Campaign name
              <input value={campaignName} onChange={event => setCampaignName(event.target.value)} maxLength={160} className="mt-1 w-full rounded-xl border border-[var(--b1)] bg-[var(--s2)] px-3 py-2 text-sm text-t1" placeholder="Example: August inactive-patient outreach" />
            </label>
            <button type="button" disabled={pending !== null || !canCreateCampaign} onClick={() => void createDraft()} className="inline-flex items-center justify-center gap-2 rounded-xl bg-[var(--indigo)] px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-40">
              <Sparkles className="h-4 w-4" aria-hidden="true" /> {pending === 'create' ? 'Creating draft…' : 'Create and generate draft'}
            </button>
          </div>
        </fieldset>
        {provider && !canCreateCampaign && <p className="mt-3 text-xs font-semibold text-amber-v">Your role has read-only campaign access. Campaign creation and mutation controls are unavailable.</p>}
      </BentoCard>

      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(340px,0.8fr)]">
        <BentoCard title="Campaign library" subtitle={campaigns === null ? 'No server-authoritative list available' : `${campaigns.length} campaign${campaigns.length === 1 ? '' : 's'}`}>
          <label className="mb-3 block text-xs font-semibold text-t2">Status filter
            <select value={filter} onChange={event => setFilter(event.target.value as (typeof FILTERS)[number])} className="ml-2 rounded-lg border border-[var(--b1)] bg-[var(--s2)] px-2 py-1 text-xs">
              {FILTERS.map(item => <option key={item} value={item}>{item === 'ALL' ? 'All' : (CAMPAIGN_STATUS_META[item]?.label ?? item)}</option>)}
            </select>
          </label>
          {pending === 'load' && <p role="status" className="text-sm text-t3">Loading campaign state…</p>}
          {campaigns !== null && filteredCampaigns.length === 0 && <p className="text-sm text-t3">No campaigns match this server-backed filter.</p>}
          <div className="space-y-3">
            {filteredCampaigns.map(campaign => {
              const status = CAMPAIGN_STATUS_META[campaign.status] ?? { label: campaign.status, badge: 'badge-blue' };
              return (
                <article key={campaign.id} className={`rounded-xl border p-4 ${selected?.id === campaign.id ? 'border-indigo' : 'border-[var(--b1)]'}`}>
                  <div className="flex items-start justify-between gap-3">
                    <div><h3 className="text-sm font-semibold text-t1">{campaign.name}</h3><p className="mt-1 text-xs text-t3">{campaign.channel?.toUpperCase() ?? 'Channel unavailable'} · {campaign.audienceType?.replaceAll('_', ' ') ?? 'Audience unavailable'}</p></div>
                    <span className={`badge ${status.badge}`}>{status.label}</span>
                  </div>
                  <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-t3">
                    <span>Audience size: {campaign.audienceSize}</span>
                    <span>Revision: {campaign.contentRevision}</span>
                    <span>Approval: {campaign.approvalCurrent ? `current (revision ${campaign.approvedRevision})` : 'not current'}</span>
                  </div>
                  <button type="button" disabled={pending !== null} onClick={() => void openCampaign(campaign.id)} className="mt-3 inline-flex items-center gap-1 text-xs font-semibold text-indigo disabled:opacity-40">
                    <ClipboardCheck className="h-3.5 w-3.5" aria-hidden="true" /> {pending === `open:${campaign.id}` ? 'Opening…' : 'Review campaign'}
                  </button>
                </article>
              );
            })}
          </div>
        </BentoCard>

        <div className="space-y-4">
          <BentoCard title="Review and authorize" subtitle="Server state and allowed actions">
            {!selected && <p className="text-sm text-t3">Select a campaign or create a draft to review content and actions.</p>}
            {selected && (
              <div className="space-y-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold text-t1">{selected.name}</h3>
                    <span className={`badge ${(CAMPAIGN_STATUS_META[selected.status] ?? { badge: 'badge-blue' }).badge}`}>{(CAMPAIGN_STATUS_META[selected.status] ?? { label: selected.status }).label}</span>
                  </div>
                  <p className="mt-1 text-xs text-t3">Content source: <span className="font-semibold text-t2">{selected.draftSource === 'ai' ? 'AI-assisted draft' : selected.draftSource === 'rule_based' ? 'Deterministic rule-based draft' : 'Not recorded'}</span></p>
                  <p className="text-xs text-t3">Channel: <span className="font-semibold text-t2">{selected.channel?.toUpperCase() ?? 'unavailable'}</span>{!selectedChannelSupported ? ' · unsupported for governed campaign launch' : ''}</p>
                  <p className="text-xs text-t3">Content revision {selected.contentRevision}; approved revision {selected.approvedRevision ?? 'none'}; approval {selected.approvalCurrent ? 'current' : 'missing or stale'}.</p>
                </div>
                <div className="rounded-xl border border-[var(--b1)] bg-[var(--s3)] p-3">
                  <p className="text-[11px] font-bold uppercase tracking-wide text-t3">SMS content under review</p>
                  <p className="mt-2 whitespace-pre-wrap text-sm text-t2">{selected.messageTemplate?.trim() || 'No draft content recorded.'}</p>
                </div>
                {!selected.approvalCurrent && selected.status === 'SCHEDULED' && <div role="alert" className="flex gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800"><AlertTriangle className="h-4 w-4 shrink-0" />Approval is stale. The server will block launch.</div>}
                <div className="flex flex-wrap gap-2">
                  {(['generate_draft', 'approve', 'launch', 'pause', 'cancel'] as const).map(action => {
                    if (!selected.allowedActions.includes(action)) return null;
                    const launchBlocked = action === 'launch' && (!selected.approvalCurrent || !selectedChannelSupported || !providerLaunchReady);
                    return <button key={action} type="button" disabled={pending !== null || launchBlocked} onClick={() => void mutate(action)} title={launchBlocked ? 'Current approval and SMS provider readiness are required' : undefined} className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold disabled:opacity-40 ${action === 'cancel' ? 'border border-red-200 text-red-700' : 'bg-[var(--indigo)] text-white'}`}>
                      {action === 'launch' ? <Play className="h-3.5 w-3.5" /> : action === 'pause' ? <PauseCircle className="h-3.5 w-3.5" /> : action === 'cancel' ? <Square className="h-3.5 w-3.5" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                      {action === 'launch' && !selectedChannelSupported ? 'Launch unavailable' : actionLabel(action, pending)}
                    </button>;
                  })}
                </div>
                {selected.allowedActions.includes('launch') && !selectedChannelSupported && <p className="text-xs font-semibold text-amber-v">Launch blocked: {selected.channel?.toUpperCase() ?? 'This channel'} is unsupported for governed campaign launch.</p>}
                {selected.allowedActions.includes('launch') && selectedChannelSupported && !providerLaunchReady && <p className="text-xs font-semibold text-amber-v">Launch blocked: {providerLabel(provider)}.</p>}
              </div>
            )}
          </BentoCard>

          <BentoCard title="Consent-gated audience" subtitle="Live deterministic preview">
            {!preview && <p className="text-sm text-t3">Audience evidence is unavailable until a governed preview succeeds.</p>}
            {preview && (
              <div className="space-y-3">
                <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-4">
                  {[
                    ['Candidates', preview.total], ['Eligible', preview.eligible],
                    ['Suppressed', preview.suppressed], ['Missing contact', preview.missingContact],
                  ].map(([label, value]) => <div key={String(label)} className="rounded-lg bg-[var(--s3)] p-2"><p className="font-semibold text-t1">{value}</p><p className="text-[10px] text-t3">{label}</p></div>)}
                </div>
                <div>
                  <p className="text-xs font-semibold text-t2">Masked eligible sample</p>
                  {preview.sample.length === 0 && <p className="mt-1 text-xs text-t3">No eligible sample returned.</p>}
                  <ul className="mt-1 space-y-1">
                    {preview.sample.map((entry, index) => <li key={`${entry.destinationMasked ?? 'none'}:${index}`} className="flex items-center gap-2 text-xs text-t3"><Users className="h-3.5 w-3.5" aria-hidden="true" />Eligible recipient {index + 1} · {entry.destinationMasked ?? 'destination unavailable'}</li>)}
                  </ul>
                  <p className="mt-2 text-[11px] text-t3">Names, full destinations, and clinical details are intentionally not displayed.</p>
                </div>
              </div>
            )}
          </BentoCard>

          {receipt && (
            <BentoCard title="Launch receipt" subtitle="Server-reported outcome">
              <div className="grid grid-cols-3 gap-2 text-center">
                {Object.entries(receipt.summary).map(([label, value]) => <div key={label} className="rounded-lg bg-[var(--s3)] p-2"><p className="font-semibold text-t1">{value}</p><p className="text-[10px] capitalize text-t3">{label.replaceAll(/([A-Z])/g, ' $1')}</p></div>)}
              </div>
              <p className="mt-3 flex items-center gap-2 text-xs text-t3"><CheckCircle2 className="h-4 w-4 text-emerald-v" />Provider mode: {receipt.provider.mode}. “Sent” is provider-state evidence, not confirmed delivery, booking, revenue, or conversion.</p>
            </BentoCard>
          )}

          <button type="button" disabled={pending !== null} onClick={() => { setPending('refresh'); setError(null); void loadAll(selected?.id).catch(cause => setError(errorMessage(cause))).finally(() => setPending(null)); }} className="inline-flex items-center gap-2 text-xs font-semibold text-indigo disabled:opacity-40">
            <RefreshCw className="h-3.5 w-3.5" /> {pending === 'refresh' ? 'Refreshing…' : 'Refresh server state'}
          </button>
        </div>
      </div>
    </div>
  );
}
