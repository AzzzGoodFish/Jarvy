import { useState } from "react";
import type { HealthSample } from "../../contract/health";
import { t } from "../i18n";

const W = 560;
const H = 124;
const PAD_L = 44;
const PAD_R = 10;
const PAD_T = 10;
const PAD_B = 22;

function fmtMb(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)}G`;
  return `${Math.round(mb)}M`;
}

function fmtClock(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function polyline(points: readonly { x: number; y: number }[]): string {
  return points.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
}

/** Minimal zero-dependency SVG memory trend chart (Host used / Server RSS / CLI RSS, A118). */
export function MemoryChart({ samples, hostTotalBytes }: { samples: readonly HealthSample[]; hostTotalBytes: number }) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  if (samples.length === 0) {
    return <div className="jv-health-chart-empty">{t("health.trendEmpty")}</div>;
  }

  const plotW = W - PAD_L - PAD_R;
  const plotH = H - PAD_T - PAD_B;
  const peak = Math.max(
    hostTotalBytes,
    ...samples.map(s => Math.max(s.hostUsedBytes, s.serverRssBytes, s.cliRssBytes)),
    64 * 1024 * 1024,
  );
  const count = samples.length;
  const xAt = (i: number) => PAD_L + (count === 1 ? plotW / 2 : (i / (count - 1)) * plotW);
  const yAt = (bytes: number) => PAD_T + plotH - Math.min(1, Math.max(0, bytes / peak)) * plotH;

  const hostPts = samples.map((s, i) => ({ x: xAt(i), y: yAt(s.hostUsedBytes) }));
  const serverPts = samples.map((s, i) => ({ x: xAt(i), y: yAt(s.serverRssBytes) }));
  const cliPts = samples.map((s, i) => ({ x: xAt(i), y: yAt(s.cliRssBytes) }));

  const active = hoverIdx !== null && samples[hoverIdx] ? samples[hoverIdx]! : samples[count - 1]!;
  const activeIdx = hoverIdx !== null && samples[hoverIdx] ? hoverIdx : count - 1;
  const firstAt = samples[0]!.at;
  const lastAt = samples[count - 1]!.at;

  return <div className="jv-health-chart-wrap">
    <div className="jv-health-chart-head">
      <div className="jv-health-legend">
        <span className="jv-health-legend-item"><i className="jv-health-dot" data-series="host"/>{t("health.legendHost")} <code>{fmtMb(active.hostUsedBytes)}</code></span>
        <span className="jv-health-legend-item"><i className="jv-health-dot" data-series="server"/>{t("health.legendServer")} <code>{fmtMb(active.serverRssBytes)}</code></span>
        <span className="jv-health-legend-item"><i className="jv-health-dot" data-series="cli"/>{t("health.legendCli")} <code>{fmtMb(active.cliRssBytes)}</code></span>
      </div>
      <span className="jv-health-chart-time">{fmtClock(active.at)}</span>
    </div>
    <svg
      className="jv-health-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label={t("health.trend24h")}
      onMouseLeave={() => setHoverIdx(null)}
      onMouseMove={event => {
        const rect = event.currentTarget.getBoundingClientRect();
        const relX = ((event.clientX - rect.left) / rect.width) * W - PAD_L;
        const idx = Math.max(0, Math.min(count - 1, Math.round((relX / plotW) * Math.max(1, count - 1))));
        setHoverIdx(idx);
      }}
    >
      {[0, 0.5, 1].map(frac => {
        const y = PAD_T + plotH * (1 - frac);
        return <g key={frac}>
          <line className="jv-health-grid" x1={PAD_L} y1={y} x2={W - PAD_R} y2={y}/>
          <text className="jv-health-axis" x={PAD_L - 6} y={y + 3} textAnchor="end">{fmtMb(peak * frac)}</text>
        </g>;
      })}
      {count > 1 && <>
        <polyline className="jv-health-line" data-series="host" points={polyline(hostPts)}/>
        <polyline className="jv-health-line" data-series="server" points={polyline(serverPts)}/>
        <polyline className="jv-health-line" data-series="cli" points={polyline(cliPts)}/>
      </>}
      {count === 1 && <>
        <circle className="jv-health-point" data-series="host" cx={hostPts[0]!.x} cy={hostPts[0]!.y} r={3}/>
        <circle className="jv-health-point" data-series="server" cx={serverPts[0]!.x} cy={serverPts[0]!.y} r={3}/>
        <circle className="jv-health-point" data-series="cli" cx={cliPts[0]!.x} cy={cliPts[0]!.y} r={3}/>
      </>}
      {hoverIdx !== null && <line className="jv-health-cursor" x1={xAt(activeIdx)} y1={PAD_T} x2={xAt(activeIdx)} y2={PAD_T + plotH}/>}
      <text className="jv-health-axis" x={PAD_L} y={H - 5} textAnchor="start">{fmtClock(firstAt)}</text>
      <text className="jv-health-axis" x={W - PAD_R} y={H - 5} textAnchor="end">{fmtClock(lastAt)}</text>
    </svg>
  </div>;
}
