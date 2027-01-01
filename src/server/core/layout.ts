// 读取 tools/export_layout.py 生成的 JSON; 不要在 TS 里手改坐标。
import raw from "../config/home_layout.json";

export interface Item {
  id: string;
  name: string;
  aliases: string[];
  color_name: string;
  pose: number[];
  size: number[];
  yaw_deg: number;
  round: boolean;
  mass_kg: number;
  enabled: boolean;
  maxAxisErrorDeg: number;
}

export const LAYOUT = raw;
export const ITEMS = raw.items as Item[];
export const WAYPOINTS = raw.waypoints;

export function waypoint(id: string) {
  const w = WAYPOINTS.find((p) => p.id === id);
  if (!w) throw new Error(`unknown waypoint ${id}`);
  return w;
}

export function item(id: string): Item | undefined {
  return ITEMS.find((i) => i.id === id);
}

export function roomOf(x: number): "living" | "bedroom" {
  return x < raw.partition.x ? "living" : "bedroom";
}

/** 用识别结果 [x, y, z, yawDeg] 覆盖固定位姿。 */
export function detectedItem(id: string, detected?: number[]): Item {
  const it = item(id)!;
  return detected ? { ...it, pose: detected.slice(0, 3), yaw_deg: detected[3] } : it;
}

/** 人类可读的机器人位置, 用于通知卡片。 */
export function describeLocation(x: number, y: number): string {
  const room = roomOf(x) === "living" ? "客厅" : "卧室";
  const near = WAYPOINTS.find((w) => Math.hypot(w.pose[0] - x, w.pose[1] - y) < 0.3);
  return near ? `${room}·${near.id} ${near.name}` : `${room}(${x.toFixed(1)}, ${y.toFixed(1)})`;
}
