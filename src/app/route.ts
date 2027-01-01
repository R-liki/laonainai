// 本项目按要求不做前端页面: 根路径返回接口目录(JSON)。
import { DISCLAIMER } from "@/server/core/config";
import { routes } from "@/server/api/routes";
import { tokensConfigured } from "@/server/api/roles";

export const dynamic = "force-dynamic";

export function GET() {
  // 强制模式(配置了令牌): 匿名请求不看接口清单(dispatch 对匿名一律 401), 只回基本说明
  if (tokensConfigured()) return Response.json({ ok: true, name: "颐护智伴(居家版) 后端服务", disclaimer: DISCLAIMER, note: "已配置访问令牌: 接口清单只向已登录的管理员页面展示; 请求头 x-api-key 带令牌访问 GET /api/whoami" }, { status: 200 });
  return Response.json({
    ok: true,
    name: "颐护智伴(居家版) —— 面向居家养老的多模态生活协助与健康异常响应机器人 · 后端服务",
    disclaimer: DISCLAIMER,
    privacy: "假名化 + 不采集人脸特征 / 不做人脸识别; 默认只显示编号",
    quickStart: ["GET /api/state", "POST /api/voice {\"text\":\"帮我拿遥控器\"}", "POST /api/sim/band {\"mode\":\"mild\"}", "GET /api/metrics"],
    endpoints: ["GET /api/health", ...routes.map((r) => `${r.method} /api/${r.path} — ${r.help}`)],
  });
}
