// OpenMANIPULATOR-X 在线 IK 与可抓性判断(与 tools/arm_reachability.py 一致, 由测试保证)。
import presets from "../config/arm_presets.json";
import { LAYOUT, type Item } from "./layout";

const K = presets.kinematics;
const L1 = Math.hypot(K.joint3_xz[0], K.joint3_xz[1]);
const BETA = Math.atan2(K.joint3_xz[1], K.joint3_xz[0]);
const L2 = K.joint4_x;
type Vec = [number, number, number];

export function toRobot(world: number[], pose: number[]): Vec {
  const yaw = (pose[2] * Math.PI) / 180;
  const dx = world[0] - pose[0];
  const dy = world[1] - pose[1];
  return [dx * Math.cos(yaw) + dy * Math.sin(yaw), -dx * Math.sin(yaw) + dy * Math.cos(yaw), world[2]];
}

function fk(q: number[]): Vec[] {
  const m = presets.arm_mount;
  const ax = m[0] + K.joint1_origin[0];
  const z0 = m[2] + K.joint1_origin[2] + K.joint2_z;
  const planar: [number, number][] = [[0, z0]];
  let r = L1 * Math.cos(BETA - q[1]);
  let z = z0 + L1 * Math.sin(BETA - q[1]);
  planar.push([r, z]);
  r += L2 * Math.cos(-(q[1] + q[2]));
  z += L2 * Math.sin(-(q[1] + q[2]));
  planar.push([r, z]);
  const th = -(q[1] + q[2] + q[3]);
  planar.push([r + K.ee_x * Math.cos(th), z + K.ee_x * Math.sin(th)]);
  return planar.map(([pr, pz]) => [ax + pr * Math.cos(q[0]), m[1] + pr * Math.sin(q[0]), pz]);
}

export function ik(target: Vec, pitch: number): number[][] {
  const m = presets.arm_mount;
  const dx = target[0] - (m[0] + K.joint1_origin[0]);
  const dy = target[1] - m[1];
  const h = target[2] - (m[2] + K.joint1_origin[2] + K.joint2_z);
  const wr = Math.hypot(dx, dy) - K.ee_x * Math.cos(pitch);
  const wh = h + K.ee_x * Math.sin(pitch);
  const c = (wr * wr + wh * wh - L1 * L1 - L2 * L2) / (2 * L1 * L2);
  if (Math.abs(c) > 1) return [];
  const out: number[][] = [];
  for (const g of [Math.acos(c), -Math.acos(c)]) {
    const th1 = Math.atan2(wh, wr) - Math.atan2(L2 * Math.sin(g), L1 + L2 * Math.cos(g));
    const q2 = BETA - th1;
    const q3 = -(th1 + g) - q2;
    const q = [Math.atan2(dy, dx), q2, q3, pitch - q2 - q3].map((v) => Math.atan2(Math.sin(v), Math.cos(v)));
    if (q.every((v, i) => v >= K.limits[i][0] - 1e-4 && v <= K.limits[i][1] + 1e-4)) out.push(q);
  }
  return out;
}

// 手指外形与余量由 tools/arm_reachability.py 生成。[沿接近方向距离, 半高]
const FINGER = K.finger_profile;
const FINGER_CLEARANCE = K.finger_clearance_m;
const LINK_HALF = K.link_half_m;

function collides(q: number[], pose: number[]): boolean {
  const pts = fk(q);
  const pitch = q[1] + q[2] + q[3];
  const yaw = (pose[2] * Math.PI) / 180;
  const table = LAYOUT.furniture.find((f) => f.id === "coffee_table")!;
  const [tx0, tx1, ty0, ty1] = table.box;
  const { torso, tray } = LAYOUT.robot;
  const samples: [number[], number][] = [];
  for (let s = 0; s < pts.length - 1; s++)
    for (let k = 0; k <= 12; k++) {
      if (s === pts.length - 2 && (k / 12) * K.ee_x > K.ee_x + FINGER[4][0]) continue;
      samples.push([[0, 1, 2].map((i) => pts[s][i] + ((pts[s + 1][i] - pts[s][i]) * k) / 12), LINK_HALF]);
    }
  const ee = pts[pts.length - 1];
  for (const [d, h] of FINGER) samples.push([[ee[0] + d * Math.cos(pitch) * Math.cos(q[0]), ee[1] + d * Math.cos(pitch) * Math.sin(q[0]), ee[2] - d * Math.sin(pitch)], h * Math.abs(Math.cos(pitch))]);
  return samples.some(([p, half]) => {
    const low = p[2] - half;
    const wx = pose[0] + p[0] * Math.cos(yaw) - p[1] * Math.sin(yaw);
    const wy = pose[1] + p[0] * Math.sin(yaw) + p[1] * Math.cos(yaw);
    if (wx >= tx0 && wx <= tx1 && wy >= ty0 && wy <= ty1 && low < table.height) return true;
    if (Math.abs(p[0] - torso.center[0]) < torso.size[0] / 2 + LINK_HALF && Math.abs(p[1] - torso.center[1]) < torso.size[1] / 2 + LINK_HALF && p[2] > torso.z[0] && p[2] < torso.z[1]) return true;
    return Math.abs(p[0] - tray.center[0]) < tray.size_xy[0] / 2 && Math.abs(p[1] - tray.center[1]) < tray.size_xy[1] / 2 && low < tray.height;
  });
}

export interface Motion { pitchDeg: number; eeZ: number; pre: number[]; grasp: number[]; lift: number[] }
interface SolveOpts { support?: number; approach?: number; lift?: number; pitches?: number[]; vertical?: boolean; top?: number }
export const PITCHES = Array.from({ length: 19 }, (_, i) => 90 - 5 * i);

/** target: 物体中心(机器人系); support: 支撑面高度(决定手指能降到多低)。 */
export function solveMotion(target: Vec, pose: number[], opts: SolveOpts = {}): Motion | null {
  const { support = target[2], approach = 0.05, lift = 0.08, pitches = PITCHES, vertical = false, top } = opts;
  const m = presets.arm_mount;
  const dx = target[0] - m[0] - K.joint1_origin[0];
  const dy = target[1] - m[1];
  const n = Math.hypot(dx, dy) || 1;
  for (const deg of pitches) {
    const p = (deg * Math.PI) / 180;
    const drop = Math.max(...FINGER.map(([d, h]) => d * Math.sin(p) + h * Math.cos(p)));
    const z = Math.max(target[2], support + FINGER_CLEARANCE + drop);
    // 预抓取时指尖必须高过物体顶面 15 mm, 否则横移过来会碰倒高物体
    const dist = top !== undefined && p > 0.3 ? Math.max(approach, (top + 0.015 - (z - drop)) / Math.sin(p)) : approach;
    const back = vertical ? 0 : dist * Math.cos(p);
    const rise = vertical ? dist : dist * Math.sin(p);
    const points: Vec[] = [[target[0] - (back * dx) / n, target[1] - (back * dy) / n, z + rise], [target[0], target[1], z], [target[0], target[1], z + lift]];
    const chosen: number[][] = [];
    for (const point of points) {
      const q = ik(point, p).find((c) => !collides(c, pose));
      if (!q) break;
      chosen.push(q);
    }
    if (chosen.length === 3) return { pitchDeg: deg, eeZ: z, pre: chosen[0], grasp: chosen[1], lift: chosen[2] };
  }
  return null;
}

export const bottomOf = (it: Item) => it.pose[2] - it.size[2] / 2;
export const itemMotion = (it: Item, pose: number[]) => solveMotion(toRobot(it.pose, pose), pose, { support: bottomOf(it), top: it.pose[2] + it.size[2] / 2 });

/** 放托盘: 与抓取同俯角(否则物体会倾斜着压到托盘), 物体底面离托盘 5 mm 松手。 */
export function solvePlace(it: Item, motion: Motion, pose: number[]): Motion | null {
  const { tray } = LAYOUT.robot;
  const z = tray.height + 0.005 + motion.eeZ - bottomOf(it);
  return solveMotion([tray.center[0], tray.center[1], z], pose, { support: -1, approach: 0.08, lift: 0.08, pitches: [motion.pitchDeg], vertical: true });
}

export function axisErrorDeg(it: Item, pose: number[]): number {
  if (it.round) return 0;
  const yaw = (pose[2] * Math.PI) / 180;
  const m = presets.arm_mount;
  const ax = m[0] + K.joint1_origin[0];
  const sx = pose[0] + ax * Math.cos(yaw) - m[1] * Math.sin(yaw);
  const sy = pose[1] + ax * Math.sin(yaw) + m[1] * Math.cos(yaw);
  const radial = (Math.atan2(it.pose[1] - sy, it.pose[0] - sx) * 180) / Math.PI;
  const d = (((it.yaw_deg - radial) % 180) + 180) % 180;
  return Math.min(d, 180 - d);
}

export function graspable(it: Item, pose: number[]): { ok: boolean; reason: string; motion?: Motion } {
  if (Math.min(it.size[0], it.size[1]) > K.gripper_max_m) return { ok: false, reason: "物体超过夹爪行程" };
  if (it.mass_kg > K.payload_kg) return { ok: false, reason: "超过负载" };
  const err = axisErrorDeg(it, pose);
  if (err > it.maxAxisErrorDeg) return { ok: false, reason: `长轴偏角 ${err.toFixed(1)}° 超过 ${it.maxAxisErrorDeg}°` };
  const motion = itemMotion(it, pose);
  if (!motion) return { ok: false, reason: "超出机械臂工作空间或碰撞" };
  return solvePlace(it, motion, pose) ? { ok: true, reason: "ok", motion } : { ok: false, reason: "托盘放置位不可达" };
}
