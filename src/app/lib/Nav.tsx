"use client";
// 页面顶栏(M6): 页面间导航 + 登录状态(GET /api/whoami) + 大字 A− / A+ + 退出。
// 未配置令牌时(演示模式)whoami 返回 admin; 请求失败(老后端没有该接口)时只显示"登录"链接, 不报错。
import Link from "next/link";
import { usePathname } from "next/navigation";
import { setToken } from "./api";
import { useFontScale } from "./useFontScale";
import { useLive } from "./useLive";

const ROLE_TEXT: Record<string, string> = { anonymous: "未登录", family: "家属", caregiver: "护理", admin: "管理员" };
const LINKS = [
  ["/family", "家属端"],
  ["/screen", "大屏"],
  ["/console", "控制台"],
] as const;

export function Nav({ title, back }: { title: string; back?: string }) {
  const pathname = usePathname();
  const { data } = useLive(["whoami"] as const, { intervalMs: 10_000, sse: false });
  const [scale, setScale] = useFontScale();
  const who = data.whoami;
  const role: string | null = who?.ok ? who.role : null;
  return (
    <header className="mb-6 border-b border-slate-300 pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-baseline gap-4">
          {back && <Link href={back} className="text-lg text-blue-700 underline">← 返回</Link>}
          <h1 className="text-3xl font-bold">{title}</h1>
        </div>
        <div className="flex flex-wrap items-center gap-3 text-lg">
          <span className="rounded-full border border-slate-300 px-2 py-1" title="适老化大字: 整页缩放">
            字号 <button className="px-2 font-bold" aria-label="减小字号" onClick={() => setScale(scale - 0.1)}>A−</button>
            <span className="px-1 text-base text-slate-500">{scale.toFixed(1)}×</span>
            <button className="px-2 font-bold" aria-label="增大字号" onClick={() => setScale(scale + 0.1)}>A+</button>
          </span>
          {role ? (
            <>
              <Link href="/login" className="rounded-full bg-slate-800 px-3 py-1 text-white">{ROLE_TEXT[role] ?? role}</Link>
              {role !== "anonymous" && <button className="rounded-full border border-slate-400 px-3 py-1" onClick={() => { setToken(null); window.location.reload(); }}>退出</button>}
            </>
          ) : (
            <Link href="/login" className="rounded-full bg-slate-800 px-3 py-1 text-white">登录</Link>
          )}
        </div>
      </div>
      <nav className="mt-3 flex flex-wrap gap-4 text-lg">
        {LINKS.map(([href, label]) => (
          <Link key={href} href={href} className={`rounded px-2 py-1 ${pathname === href ? "bg-blue-100 font-bold text-blue-800" : "text-slate-700 hover:underline"}`}>{label}</Link>
        ))}
      </nav>
    </header>
  );
}
