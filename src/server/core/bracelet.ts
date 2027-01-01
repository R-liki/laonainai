// 模拟手环(第一版全部模拟数据; 真实 BLE 适配器走 /api/bracelet/ingest)。
import type { Engine } from "./engine";
import type { BandMode, Bracelet, Sample } from "./types";

const PROFILE: Record<BandMode, { hr: number; spo2: number }> = {
  normal: { hr: 74, spo2: 97 },
  mild: { hr: 118, spo2: 95 },
  urgent: { hr: 138, spo2: 94 },
  brady: { hr: 45, spo2: 96 },
  low_spo2: { hr: 88, spo2: 91.5 },
  critical_spo2: { hr: 96, spo2: 87 },
  offline: { hr: 0, spo2: 0 },
  off_wrist: { hr: 0, spo2: 0 },
  low_battery: { hr: 76, spo2: 97 },
  invalid: { hr: 0, spo2: 97 },
};
export const BAND_MODES = Object.keys(PROFILE) as BandMode[];

export function sampleBracelet(e: Engine, br: Bracelet): Sample {
  const p = PROFILE[br.mode];
  const base = br.last?.battery ?? 86;
  const battery = br.mode === "low_battery" ? 6 : base < 20 ? 86 : Number((base - 0.001).toFixed(3));
  const jitter = (amp: number) => Math.round((e.random() - 0.5) * 2 * amp);
  const gone = br.mode === "offline" || br.mode === "off_wrist";
  return {
    ts: e.now,
    deviceId: br.deviceId,
    hr: gone ? null : br.mode === "invalid" ? 0 : p.hr + jitter(3),
    spo2: gone ? null : Math.round(Math.min(99, p.spo2 + jitter(1) * 0.5)),
    battery: Math.round(battery * 1000) / 1000,
    link: br.mode === "offline" ? "offline" : "online",
    wearing: br.mode !== "off_wrist",
  };
}
