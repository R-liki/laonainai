// 栅格 A*(禁止斜穿墙角) + 视线平滑。与 tools/check_home_geometry.py 同一套规则。
import { LAYOUT } from "./layout";
import type { NavPlan } from "./types";

const RES = 0.05;
const NX = Math.round(LAYOUT.room.width / RES);
const NY = Math.round(LAYOUT.room.depth / RES);
let gridCache: Uint8Array | null = null;

function rectDist(x: number, y: number, b: number[]): number {
  return Math.hypot(Math.max(b[0] - x, 0, x - b[1]), Math.max(b[2] - y, 0, y - b[3]));
}

function grid(): Uint8Array {
  if (gridCache) return gridCache;
  const g = new Uint8Array(NX * NY);
  for (let i = 0; i < NX; i++)
    for (let j = 0; j < NY; j++) {
      const x = (i + 0.5) * RES;
      const y = (j + 0.5) * RES;
      g[i * NY + j] = LAYOUT.obstacles.every((b) => rectDist(x, y, b) > LAYOUT.robot.nav_radius) ? 1 : 0;
    }
  return (gridCache = g);
}

const isFree = (i: number, j: number) => i >= 0 && j >= 0 && i < NX && j < NY && grid()[i * NY + j] === 1;
const cellOf = (x: number, y: number): [number, number] => [Math.floor(x / RES), Math.floor(y / RES)];
const center = (i: number, j: number): [number, number] => [(i + 0.5) * RES, (j + 0.5) * RES];

function nearestFree(i: number, j: number): [number, number] | null {
  for (let r = 0; r < 12; r++)
    for (let di = -r; di <= r; di++)
      for (let dj = -r; dj <= r; dj++) if (isFree(i + di, j + dj)) return [i + di, j + dj];
  return null;
}

function lineOfSight(a: [number, number], b: [number, number]): boolean {
  const n = Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / (RES / 2));
  for (let k = 0; k <= n; k++) {
    const t = n === 0 ? 0 : k / n;
    const [i, j] = cellOf(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t);
    if (!isFree(i, j)) return false;
  }
  return true;
}

export function findPath(from: [number, number], to: [number, number]): [number, number][] | null {
  const s = nearestFree(...cellOf(...from));
  const g = cellOf(...to);
  if (!s || !isFree(...g)) return null;
  const goal = g[0] * NY + g[1];
  const start = s[0] * NY + s[1];
  const cost = new Map<number, number>([[start, 0]]);
  const came = new Map<number, number>();
  const open: [number, number][] = [[0, start]];
  while (open.length) {
    let best = 0;
    for (let k = 1; k < open.length; k++) if (open[k][0] < open[best][0]) best = k;
    const [, cur] = open.splice(best, 1)[0];
    if (cur === goal) break;
    const ci = Math.floor(cur / NY);
    const cj = cur % NY;
    for (let di = -1; di <= 1; di++)
      for (let dj = -1; dj <= 1; dj++) {
        if ((!di && !dj) || !isFree(ci + di, cj + dj)) continue;
        if (di && dj && !(isFree(ci + di, cj) && isFree(ci, cj + dj))) continue;
        const next = (ci + di) * NY + cj + dj;
        const nc = cost.get(cur)! + Math.hypot(di, dj);
        if (nc < (cost.get(next) ?? Infinity)) {
          cost.set(next, nc);
          came.set(next, cur);
          open.push([nc + Math.hypot(ci + di - g[0], cj + dj - g[1]), next]);
        }
      }
  }
  if (goal !== start && !came.has(goal)) return null;
  const cells: [number, number][] = [];
  for (let c: number | undefined = goal; c !== undefined; c = came.get(c)) cells.unshift(center(Math.floor(c / NY), c % NY));
  const raw: [number, number][] = [from, ...cells.slice(1, -1), to];
  const smooth: [number, number][] = [raw[0]];
  let anchor = 0;
  while (anchor < raw.length - 1) {
    let far = raw.length - 1;
    while (far > anchor + 1 && !lineOfSight(raw[anchor], raw[far])) far--;
    smooth.push(raw[far]);
    anchor = far;
  }
  return smooth;
}

export const angleDiff = (a: number, b: number) => ((((a - b) % 360) + 540) % 360) - 180;

export function planNav(from: [number, number, number], to: [number, number, number]): NavPlan | null {
  const dist = Math.hypot(to[0] - from[0], to[1] - from[1]);
  const path = dist < 0.15 ? ([[from[0], from[1]], [to[0], to[1]]] as [number, number][]) : findPath([from[0], from[1]], [to[0], to[1]]);
  if (!path) return null;
  let lengthM = 0;
  for (let k = 1; k < path.length; k++) lengthM += Math.hypot(path[k][0] - path[k - 1][0], path[k][1] - path[k - 1][1]);
  const heading = (a: [number, number], b: [number, number]) => (Math.atan2(b[1] - a[1], b[0] - a[0]) * 180) / Math.PI;
  const omega = (LAYOUT.robot.max_yaw_rate * 180) / Math.PI;
  const first = lengthM > 0.02 ? heading(path[0], path[1]) : from[2];
  const last = lengthM > 0.02 ? heading(path[path.length - 2], path[path.length - 1]) : from[2];
  return {
    from,
    to,
    path,
    lengthM,
    rotStartS: Math.abs(angleDiff(first, from[2])) / omega,
    driveS: lengthM / LAYOUT.robot.max_speed,
    rotEndS: Math.abs(angleDiff(to[2], last)) / omega,
  };
}

/** 计划执行到 elapsed 秒时的位姿(用于仿真, 以及被抢占时原地停车)。 */
export function poseAt(plan: NavPlan, elapsed: number): [number, number, number] {
  const { path, from, to } = plan;
  if (elapsed >= plan.rotStartS + plan.driveS + plan.rotEndS) return to;
  if (elapsed <= plan.rotStartS) return from;
  let left = Math.min(elapsed - plan.rotStartS, plan.driveS) * LAYOUT.robot.max_speed;
  for (let k = 1; k < path.length; k++) {
    const dx = path[k][0] - path[k - 1][0];
    const dy = path[k][1] - path[k - 1][1];
    const len = Math.hypot(dx, dy);
    if (left <= len || k === path.length - 1) {
      const t = len ? Math.min(1, left / len) : 1;
      return [path[k - 1][0] + dx * t, path[k - 1][1] + dy * t, (Math.atan2(dy, dx) * 180) / Math.PI];
    }
    left -= len;
  }
  return to;
}
