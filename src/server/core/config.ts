// 演示参数默认值(文档 §5.6)。仅为演示阈值, 不是医学标准。
import { LAYOUT } from "./layout";
import type { MedSchedule, Rules } from "./types";

export const DEFAULT_RULES: Rules = {
  consecutiveSamples: 3,
  minDurationS: 5,
  ackTimeoutS: 15,
  renotifyAfterConfirmS: 60,
  recoverySamples: 3,
  deviceDebounceSamples: 3,
  medRemindAgainS: 15,
  medAckTimeoutS: 30,
  medDeliveryDeadlineS: 600,
  fetchConfirmTimeoutS: 30,
  handoverTimeoutS: 20,
  // 文档建议 0.08–0.10 m; tools/arm_reachability.py 显示 8 cm 时仅 64% 可抓, 故收紧到 5 cm。
  arrivalGateM: 0.05,
  arrivalGateDeg: 3,
  lowBatteryPct: 10,
  hrValid: [25, 220],
  spo2Valid: [50, 100],
  mild: { hrHigh: 110, hrLow: 50, spo2Low: 93 },
  urgent: { hrHigh: 130, hrLow: 40, spo2Low: 90 },
  // 紧急联系"先问老人": 先询问(ackTimeoutS); 沉默则倒计时 10 s 再联系家属并拨 120; 老人说"不需要"则不联系,
  // 2 分钟后仍异常再问一次, 最多再问 2 次。时长可按用户确认结果调整(见 docs/项目计划.md §4)。
  helpCountdownS: 10,
  helpReaskAfterDeclineS: 120,
  helpMaxReasks: 2,
  call120OnSilence: true,
};

// 老人编号统一从布局(单一数据源)派生并按编号排序; 其他模块(路由/查询/引擎初始状态)都从这里引用。
export const ELDER_IDS: string[] = LAYOUT.elders.map((e) => e.id).sort();

const ELDER_NAMES: Record<string, string> = { A01: "张奶奶", A02: "李爷爷" };

/** 编号 ↔ 称呼 映射, 只写入独立的 identity schema, 不进业务表与日志。 */
export const IDENTITY_SEED = ELDER_IDS.map((elderId) => ({
  elderId,
  displayName: ELDER_NAMES[elderId] ?? elderId,
  familyContact: "子女端(演示)",
}));

const elderInRoom = (room: string): string => LAYOUT.elders.find((e) => e.room === room)?.id ?? ELDER_IDS[0];

export const DEFAULT_SCHEDULES: MedSchedule[] = [
  { id: `med-${elderInRoom("bedroom").toLowerCase()}-0800`, elderId: elderInRoom("bedroom"), time: "08:00", medName: "早餐后的药(模拟)", slot: "1号槽", color: "蓝色", waypointId: "P3", enabled: true },
  { id: `med-${elderInRoom("living").toLowerCase()}-1230`, elderId: elderInRoom("living"), time: "12:30", medName: "午餐后的药(模拟)", slot: "2号槽", color: "黄色", waypointId: "P2", enabled: true },
];

export const TZ_OFFSET_MIN = 8 * 60; // Asia/Shanghai
export const ACTION_SECONDS = { detect: 2, grasp: 6, place_tray: 5, safe_pose: 2.5 } as const;
export const PRIORITY = { emergency: 0, med_remind: 1, fetch: 2, return_home: 3, patrol: 4 } as const;
export const PRIVACY_NOTICE = [
  "本系统采用假名化: 业务数据与日志只记录编号(A01/A02), 编号与称呼的对应关系单独存放。",
  "不做人脸识别, 不采集人脸特征; 人体检测只输出结构化字段, 不保存图像或视频, 不上传云端。",
  "语音只用于执行固定指令, 不作为身份认证; 后端只接收识别后的文本。",
  "健康数据最小必要保存: 原始读数保留 24 小时。数值仅用于提醒、确认与通知, 不构成医疗诊断。",
  "紧急情况只通知家属/护理端, 机器人不前往、不承诺救援。",
];
export const DISCLAIMER = "仅提醒、确认与通知, 不构成医疗诊断; 阈值为演示参数。";
