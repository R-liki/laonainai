// M3 抓取策略规划器: 识别结果 + kinematics 可行域 -> 提示词 -> LLM 结构化输出 -> 策略参数。
// LLM 只能在"可行俯角清单"与数值范围内选; 选出的参数还要再过一次 kinematics(在线 IK + 碰撞 + 能放上托盘), 不通过就回退预设。
// 纯函数, 无 IO。只在 external 执行器、取物任务处于 confirm(等老人确认)阶段时才可能被用到。
import { z } from "zod";
import { PITCHES, bottomOf, itemMotion, solveMotion, solvePlace, toRobot, type Motion } from "../kinematics";
import type { Item } from "../layout";
import type { GraspStrategy } from "../types";
import { extractJson } from "./intent_llm";
import type { GraspContext, LlmMessage } from "./types";

export const STRATEGY_LIMITS = { pitchDeg: [0, 90], approachM: [0.02, 0.12], liftM: [0.03, 0.15] } as const;
export const GraspStrategySchema = z.object({
  pitch_deg: z.number().int().min(0).max(90),
  approach_m: z.number().min(STRATEGY_LIMITS.approachM[0]).max(STRATEGY_LIMITS.approachM[1]),
  lift_m: z.number().min(STRATEGY_LIMITS.liftM[0]).max(STRATEGY_LIMITS.liftM[1]),
  grip: z.enum(["gentle", "firm"]),
  speed: z.enum(["slow", "normal"]),
  reason: z.string().max(80).optional(),
});

/** 该物品在该机器人位姿下, 哪些俯角能无碰撞地完成 预抓取 → 抓取 → 抬起。 */
export const feasiblePitches = (it: Item, pose: number[]): number[] =>
  PITCHES.filter((deg) => solveMotion(toRobot(it.pose, pose), pose, { support: bottomOf(it), top: it.pose[2] + it.size[2] / 2, pitches: [deg] }));

/** kinematics 预设: 第一个无碰撞的俯角 + 默认接近 / 抬起距离(与 itemMotion 完全一致, 有单测保证)。 */
export function presetStrategy(it: Item, pose: number[], reason = "kinematics 预设"): GraspStrategy {
  const m = itemMotion(it, pose);
  return { pitchDeg: m?.pitchDeg ?? 60, approachM: 0.05, liftM: 0.08, grip: it.mass_kg >= 0.15 ? "firm" : "gentle", speed: "normal", source: "preset", reason };
}

/** 模型输出 -> 策略。不合法、或俯角不在可行清单里 -> null(回退预设)。 */
export function parseStrategy(raw: string, ctx: GraspContext): GraspStrategy | null {
  const json = extractJson(raw);
  if (!json || typeof json !== "object") return null;
  const parsed = GraspStrategySchema.safeParse(json);
  if (!parsed.success) return null;
  const { pitch_deg, approach_m, lift_m, grip, speed, reason } = parsed.data;
  if (!ctx.feasiblePitches.includes(pitch_deg)) return null;
  return { pitchDeg: pitch_deg, approachM: approach_m, liftM: lift_m, grip, speed, source: "llm", reason: reason ?? "" };
}

/** 用策略参数重新解 IK: 俯角就用策略给的那个, 不再自动换别的俯角。 */
export function strategyMotion(it: Item, pose: number[], s: GraspStrategy): Motion | null {
  return solveMotion(toRobot(it.pose, pose), pose, { support: bottomOf(it), top: it.pose[2] + it.size[2] / 2, approach: s.approachM, lift: s.liftM, pitches: [s.pitchDeg] });
}

/** 判定一条策略能不能用: 解得出、放得上托盘。预设策略永远返回 ok=false(表示"不替换预设")。 */
export function evaluateStrategy(it: Item, pose: number[], s: GraspStrategy | null | undefined): { ok: boolean; motion: Motion | null; reason: string } {
  if (!s || s.source === "preset") return { ok: false, motion: null, reason: "preset" };
  const m = strategyMotion(it, pose, s);
  if (!m) return { ok: false, motion: null, reason: "ik_unreachable_or_collision" };
  if (!solvePlace(it, m, pose)) return { ok: false, motion: null, reason: "tray_unreachable" };
  return { ok: true, motion: m, reason: s.reason };
}

/** 给模型的输入: 物品尺寸 / 重量、识别到的位姿、机器人位姿、预设参数、可行俯角与取值范围。 */
export function graspContext(it: Item, robotPose: number[], detected?: number[]): GraspContext {
  const current = detected ? { ...it, pose: detected.slice(0, 3), yaw_deg: detected[3] } : it;
  return {
    itemId: it.id, itemName: it.name, sizeMm: it.size.map((v) => Math.round(v * 1000)), massKg: it.mass_kg, round: it.round,
    nominalPose: it.pose, detectedPose: detected ?? null, robotPose,
    preset: presetStrategy(current, robotPose), feasiblePitches: feasiblePitches(current, robotPose),
  };
}

export function buildGraspMessages(ctx: GraspContext): LlmMessage[] {
  const system = [
    "你是机械臂抓取策略助手。给你一个物体的尺寸、重量、位姿和机器人位姿, 以及 kinematics 已算好的可行俯角清单, 请选一组抓取参数。",
    '只输出 JSON: {"pitch_deg": <必须是 feasible_pitch_deg 里的一个>, "approach_m": <预抓取离物体的距离, 0.02~0.12>, "lift_m": <抓住后抬起高度, 0.03~0.15>, "grip": "gentle"|"firm", "speed": "slow"|"normal", "reason": "<不超过 20 字>"}。',
    "经验: 细高或圆柱形物体用更陡(更小)的俯角; 轻软的物体用 gentle + slow; 重的用 firm。拿不准就照抄 preset 的数值。",
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: JSON.stringify(ctx) },
  ];
}
