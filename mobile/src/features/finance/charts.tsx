import { memo, useMemo } from 'react';
import { Text, View } from 'react-native';
import Svg, { Circle, Defs, Line, LinearGradient, Path, Rect, Stop } from 'react-native-svg';
import { useTheme } from '../../theme';
import { money, MotionCard, useProgress } from '../subscriptions/ui';
import { dashboardColors, useDashboardValue } from '../../components/dashboard-ui';
const colors = [dashboardColors.blue, dashboardColors.green, dashboardColors.purple, dashboardColors.amber, '#D64958'];
type ChartProps = { title: string; values: Record<string, number>; kind?: 'bar' | 'line' | 'ring'; currency?: boolean; compact?: boolean };

export function FinanceChart(props: ChartProps) {
  return props.compact && props.kind !== 'ring'
    ? <DashboardRevenueChart title={props.title} values={props.values} line={props.kind === 'line'} />
    : <FullFinanceChart {...props} />;
}

const DashboardRevenueChart = memo(function DashboardRevenueChart({ title, values, line }: { title: string; values: Record<string, number>; line: boolean }) {
  const t = useTheme();
  const progress = useDashboardValue(1, 1200);
  const { entries, points, path, length, baseline, accessibilityLabel } = useMemo(() => {
    const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).slice(-31);
    const max = Math.max(0, ...entries.map(([, value]) => value));
    const min = Math.min(0, ...entries.map(([, value]) => value));
    const span = max - min;
    const y = (value: number) => span ? 10 + (max - value) * 86 / span : 96;
    const points = entries.map(([, value], index) => ({ x: line ? (entries.length === 1 ? 150 : 12 + index * 276 / (entries.length - 1)) : 10 + (index + 0.5) * 280 / entries.length, y: y(value) }));
    let distance = 0;
    const path = points.map(({ x, y }, i) => {
      if (i > 0) distance += Math.hypot(x - points[i - 1].x, y - points[i - 1].y);
      return (i ? 'L' : 'M') + x + ',' + y;
    }).join(' ');
    return { entries, points, path, length: Math.max(distance, 1), baseline: y(0), accessibilityLabel: entries.map(([label, value]) => label + ': ' + money(value)).join(', ') };
  }, [line, values]);
  const accent = line ? (t.isDark ? '#7BDCCB' : dashboardColors.blue) : (t.isDark ? '#9CC5D5' : dashboardColors.purple);
  const barWidth = Math.min(30, 140 / Math.max(1, entries.length));
  const area = points.length > 1 ? path + ' L' + points.at(-1)!.x + ',' + baseline + ' L' + points[0].x + ',' + baseline + ' Z' : '';
  return <View style={{ padding: 13, gap: 7, borderRadius: 16, backgroundColor: t.inset }}>
    <Text style={{ color: t.text, fontWeight: '800', fontSize: 14 }}>{title}</Text>
    {!entries.length ? <Text style={{ color: t.muted, fontSize: 12 }}>No records in this period.</Text> : <>
      <Svg width="100%" height={113} viewBox="0 0 300 106" role="img" aria-label={accessibilityLabel}>
        <Defs><LinearGradient id="dashboard-revenue-fill" x1="0%" y1="0%" x2="0%" y2="100%">
          <Stop offset="0%" stopColor={accent} stopOpacity={0.35} /><Stop offset="100%" stopColor={accent} stopOpacity={0.015} />
        </LinearGradient></Defs>
        {[10, 53, 96].map(y => <Line key={y} x1="10" x2="290" y1={y} y2={y} stroke={t.border} strokeDasharray="3 4" />)}
        <Line x1="10" x2="290" y1={baseline} y2={baseline} stroke={t.border} />
        {line ? <>
          {!!area && <Path d={area} fill="url(#dashboard-revenue-fill)" opacity={progress} />}
          <Path d={path} fill="none" stroke={accent} strokeWidth={2.75} strokeLinecap="round" strokeLinejoin="round" strokeDasharray={[length, length]} strokeDashoffset={length * (1 - progress)} />
          {points.length === 1 && <Circle cx={points[0].x} cy={points[0].y} r={4 * progress} fill={accent} />}
        </> : points.map(({ x, y }, i) => <Rect key={entries[i][0]} x={x - barWidth / 2} y={baseline + Math.min(0, y - baseline) * progress} width={barWidth} height={Math.abs(y - baseline) * progress} rx={3} fill={entries[i][1] < 0 ? t.error : accent} />)}
      </Svg>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', gap: 8 }}>
        <Text style={{ color: t.muted, fontSize: 11 }}>{entries[0][0]}</Text>
        {entries.length > 1 && <Text style={{ color: t.muted, fontSize: 11 }}>{entries.at(-1)?.[0]}</Text>}
      </View>
    </>}
  </View>;
});

function FullFinanceChart({ title, values, kind = 'bar', currency = true }: ChartProps) {
  const t = useTheme(); const progress = useProgress(JSON.stringify(values));
  const entries = Object.entries(values).sort(([a], [b]) => a.localeCompare(b)).slice(-31); const max = Math.max(0, ...entries.map(([, value]) => value)), min = Math.min(0, ...entries.map(([, value]) => value)); const span = Math.max(1, max - min); const total = entries.reduce((sum, [, value]) => sum + Math.max(0, value), 0);
  const y = (value: number) => 20 + (max - value * progress) / span * 120;
  const baseline = y(0);
  let offset = 0;
  const points = entries.map(([, value], index) => [20 + index * 280 / Math.max(1, entries.length - 1), y(value)]);
  return <MotionCard><View style={{ backgroundColor: t.surface, borderColor: t.border, borderWidth: 1, borderRadius: 20, padding: 18, gap: 12 }}>
    <Text style={{ color: t.text, fontWeight: '800', fontSize: 17 }}>{title}</Text>
    {!entries.length ? <Text style={{ color: t.muted }}>No records in this period.</Text> : <>
      <Svg width="100%" height={170} viewBox="0 0 320 170" role="img" aria-label={entries.map(([label, value]) => label + ': ' + (currency ? money(value) : value)).join(', ')}>
        {kind === 'ring' ? <><Circle cx="160" cy="82" r="62" fill="none" stroke={t.inset} strokeWidth="16" />{entries.map(([label, value], index) => { const length = total ? Math.max(0, value) / total * 390 * progress : 0; const before = offset; offset += length; return <Circle key={label} cx="160" cy="82" r="62" fill="none" stroke={colors[index % colors.length]} strokeWidth="16" strokeDasharray={`${length} 390`} strokeDashoffset={-before} rotation="-90" origin="160,82" />; })}</> : <>
          <Line x1="15" x2="310" y1={baseline} y2={baseline} stroke={t.border} />
          {kind === 'line' ? <Path d={points.map(([x, y], i) => `${i ? 'L' : 'M'}${x},${y}`).join(' ')} stroke={t.accent} strokeWidth="3" fill="none" /> : entries.map(([label, value], index) => <Rect key={label} x={18 + index * 285 / entries.length} y={Math.min(baseline, y(value))} width={Math.max(3, 230 / entries.length)} height={Math.abs(y(value) - baseline)} rx="3" fill={value < 0 ? '#F59E0B' : colors[index % colors.length]} />)}
        </>}
      </Svg>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>{entries.map(([label, value], index) => <Text key={label} style={{ color: kind === 'ring' ? colors[index % colors.length] : t.muted, fontSize: 11 }}>{label}: {currency ? money(value) : value}</Text>)}</View>
      {kind === 'ring' && min < 0 && <Text style={{ color: t.muted, fontSize: 12 }}>Ring proportions use positive net collections. Negative amounts from reversals are listed above.</Text>}
    </>}
  </View></MotionCard>;
}
