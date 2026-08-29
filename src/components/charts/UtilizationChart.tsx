import { RadarChart, PolarGrid, PolarAngleAxis, Radar, ResponsiveContainer } from 'recharts';
import { useApiResource } from '../../hooks/useApiResource';
import { mapProviderProfile, type ApiProviderProfile } from '../../lib/apiAdapters';

export default function UtilizationChart() {
  const { data: providerRecords } = useApiResource<ApiProviderProfile, ReturnType<typeof mapProviderProfile>>('/v1/providers/overview?limit=8', [], mapProviderProfile);
  // Only clinicians whose utilisation was actually measured are plotted. A null
  // is not a zero: a provider with no recorded availability has no denominator,
  // and drawing them at the origin would show a full roster of idle clinicians.
  const data = providerRecords
    .filter((d): d is typeof d & { utilization: number } => d.utilization !== null)
    .slice(0, 8)
    .map(d => ({
      name: d.name.replace('Dr. ', '').split(' ')[0],
      utilization: d.utilization,
    }));

  if (data.length === 0) {
    return (
      <div className="flex h-[220px] items-center justify-center rounded-xl border border-dashed border-[var(--b1)] px-4 text-center text-xs text-t3">
        No clinician has recorded availability, so utilisation cannot be measured yet.
      </div>
    );
  }

  return (
    <ResponsiveContainer width="100%" height={220}>
      <RadarChart data={data}>
        <PolarGrid stroke="#E5EAF0" />
        <PolarAngleAxis dataKey="name" tick={{ fontSize: 11, fill: '#9CA3AF' }} />
        <Radar name="Utilization" dataKey="utilization" stroke="#4F46E5" fill="#4F46E5" fillOpacity={0.1} strokeWidth={2} />
      </RadarChart>
    </ResponsiveContainer>
  );
}
