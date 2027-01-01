// 本项目按要求不做前端页面: 根路径返回接口目录(JSON)。
import { DISCLAIMER } from "@/server/core/config";
import { routes } from "@/server/api/routes";

export const dynamic = "force-dynamic";

export function GET() {
  return Response.json({
    ok: true,
    name: "颐护智伴(居家版) —— 面向居家养老的多模态生活协助与健康异常响应机器人 · 后端服务",
    disclaimer: DISCLAIMER,
    privacy: "假名化 + 不采集人脸特征 / 不做人脸识别; 默认只显示编号",
    quickStart: ["GET /api/state", "POST /api/voice {\"text\":\"帮我拿遥控器\"}", "POST /api/sim/band {\"mode\":\"mild\"}", "GET /api/metrics"],
    endpoints: ["GET /api/health", ...routes.map((r) => `${r.method} /api/${r.path} — ${r.help}`)],
  });
}
