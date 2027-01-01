"use client";
// 口令登录(M6): 输入部署者在 .env 里配置的口令(HOME_CARE_TOKEN_FAMILY / _CAREGIVER / _ADMIN), 用 GET /api/whoami 验证后存 localStorage;
// 本页不注册、不找回口令。未配置任何令牌时(演示模式, whoami 的 enforced = false)后端不校验口令 → 页面只给提示 + 直接进入。
// 登录后的跳转目标 next 取自地址栏(不用 useSearchParams: 静态渲染要求 Suspense), 只收站内路径, 其余回 /console。
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, getToken, isDenied, setToken } from "@/app/lib/api";
import { Nav } from "@/app/lib/Nav";
import { useLive } from "@/app/lib/useLive";

const HOME = "/console";
const DEMO_TEXT = "当前未配置访问口令（演示模式），所有页面可直接打开";
const ROLE_TEXT: Record<string, string> = { anonymous: "未登录", family: "家属", caregiver: "护理", admin: "管理员" };
const CAPABILITIES = [["names", "查看称呼"], ["rawVitals", "查看原始读数与事件"], ["admin", "管理"]] as const;

/** GET /api/whoami 的响应(server/api/roles.ts capabilitiesOf) */
interface Whoami { ok?: boolean; enforced?: boolean; role?: string; level?: number; capabilities?: Record<string, boolean | undefined> }

// 浅色页面上的大号控件(与 /screen 的深色大按钮不是一套)
const FIELD = "mt-4 block w-full rounded-xl border-4 border-slate-400 bg-white px-6 py-5 text-3xl focus-visible:outline-4 focus-visible:outline-offset-4 focus-visible:outline-blue-300";
const SUBMIT = "min-h-20 rounded-2xl bg-blue-700 px-12 py-6 text-3xl font-bold text-white hover:bg-blue-800 focus-visible:outline-4 focus-visible:outline-offset-4 focus-visible:outline-blue-300 disabled:cursor-not-allowed disabled:opacity-50";
const SECONDARY = "min-h-20 rounded-2xl border-4 border-slate-500 bg-white px-12 py-6 text-3xl font-bold text-slate-900 hover:bg-slate-100 focus-visible:outline-4 focus-visible:outline-offset-4 focus-visible:outline-slate-400";

/** 跳转目标只收站内路径: 以单个 / 开头("//主机" 与 "/\\主机" 会被浏览器当成外站, 控制字符 / 制表符会被浏览器忽略后再跳到外站),
 *  且只由可打印 ASCII 组成; 其余一律回 /console */
function safeNext(raw: string | null): string {
  if (!raw || !/^\/(?![\/\\])[\x21-\x7E]+$/.test(raw)) return HOME;
  return raw;
}

export default function LoginPage() {
  const router = useRouter();
  const { data, error } = useLive(["whoami"] as const, { intervalMs: 10_000, sse: false });
  const who = data.whoami as Whoami | undefined;
  const [next, setNext] = useState(HOME);
  const [input, setInput] = useState("");
  const [demo, setDemo] = useState(false); // 提交时后端答复"演示模式": 改显示提示 + 直接进入
  const [stored, setStored] = useState(false); // 浏览器里是否存着令牌(localStorage 只能在客户端读)
  const [busy, setBusy] = useState(false);
  const lock = useRef(false); // 事件回调里用: disabled 渲染出来之前的那一拍也挡住重复提交
  const [notice, setNotice] = useState<string | null>(null);

  // next 只能在客户端从地址栏取; 延后一个宏任务, 不在 effect 里同步 setState
  useEffect(() => {
    const t = setTimeout(() => {
      setNext(safeNext(new URLSearchParams(window.location.search).get("next")));
      setStored(!!getToken());
    }, 0);
    return () => clearTimeout(t);
  }, []);

  // 当前登录身份(whoami 到达后才有); 演示模式 = 提交时后端答复 或 当前 whoami 已说明未配置令牌
  const current = who?.ok ? { ...who, role: who.role ?? "anonymous" } : null;
  const demoMode = demo || current?.enforced === false;
  // 演示模式对谁都是 admin: 没存令牌的匿名访客点"退出"没有意义, 不显示
  const canLogout = !demoMode || stored;

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (lock.current) return;
    const pass = input.trim();
    if (!pass) { setNotice("请输入口令"); return; }
    lock.current = true;
    setBusy(true);
    setNotice(null);
    try {
      // 只带输入的口令(不带已存令牌); api() 自己不抛错(网络错误也返回 ok:false + message), 这里再兜一层
      const r = await api("whoami", undefined, { token: pass });
      if (!r.ok) {
        setNotice(isDenied(r) ? "口令无效" : `无法登录：${r.message ?? "服务没有返回原因"}`);
      } else if (r.enforced === false) {
        setDemo(true); // 演示模式不校验口令: 不存令牌, 改显示提示 + 直接进入
      } else if (r.role && r.role !== "anonymous") {
        setToken(pass);
        router.push(next);
      } else {
        setInput(""); // 口令错误: 清空, 方便重输
        setNotice("口令无效"); // whoami 是公开接口: 口令错误不是 401, 而是 200 + role: anonymous
      }
    } catch (err) {
      setNotice(`无法登录：没收到有效回复（${(err as Error).message}）`);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };

  const logout = () => { setToken(null); window.location.reload(); };

  return (
    <main className="mx-auto max-w-5xl px-6 py-6 text-slate-900">
      <Nav title="颐护智伴 · 登录" back="/family" />
      <div className="flex flex-col gap-8">
        {demoMode ? (
          <section aria-labelledby="login-demo" className="rounded-2xl border-4 border-amber-400 bg-amber-50 p-8">
            <h2 id="login-demo" className="text-4xl font-bold text-amber-800">演示模式</h2>
            <p className="mt-4 text-3xl">{DEMO_TEXT}</p>
            <button type="button" className={`${SECONDARY} mt-8`} onClick={() => router.push(next)}>直接进入</button>
          </section>
        ) : (
          <form onSubmit={(e) => void submit(e)} aria-busy={busy} className="rounded-2xl border-2 border-slate-300 bg-white p-8">
            <label htmlFor="token" className="text-3xl font-bold">访问口令</label>
            <input id="token" type="password" autoComplete="off" spellCheck={false} placeholder="输入口令" value={input} onChange={(e) => setInput(e.target.value)} readOnly={busy} className={FIELD} />
            <button type="submit" className={`${SUBMIT} mt-8`} disabled={busy}>登录</button>
            <p className="mt-4 text-2xl text-slate-500">登录后前往：{next}</p>
            {notice && <p role="alert" className="mt-4 text-3xl font-bold text-red-700">{notice}</p>}
          </form>
        )}

        {current && <StatusCard who={current} onLogout={logout} canLogout={canLogout} />}
        {error && <p className="text-2xl text-amber-700">获取登录状态失败：{error.message ?? "没有收到有效回复"}</p>}

        <p className="text-2xl text-slate-600">口令由部署者在 .env 里配置（HOME_CARE_TOKEN_FAMILY / _CAREGIVER / _ADMIN），本页不注册、不找回。</p>
      </div>
    </main>
  );
}

/** 已登录(或演示模式)时再访问 /login: 当前角色、权限列表、退出登录(canLogout=false 时不显示"退出": 演示模式且浏览器里没存令牌) */
function StatusCard({ who, onLogout, canLogout }: { who: Whoami; onLogout: () => void; canLogout: boolean }) {
  const role = who.role ?? "anonymous";
  const caps = who.capabilities ?? {};
  return (
    <section aria-labelledby="login-status" className="rounded-2xl border-2 border-slate-300 bg-white p-8">
      <h2 id="login-status" className="text-4xl font-bold">当前登录状态</h2>
      <p className="mt-4 text-3xl">
        当前角色：<b>{ROLE_TEXT[role] ?? role}</b>
        {who.level != null && <span className="text-2xl text-slate-500">（权限级别 {who.level} / 3）</span>}
      </p>
      <ul className="mt-4 space-y-3 text-3xl">
        {CAPABILITIES.map(([key, label]) => (
          <li key={key} className={caps[key] ? "text-green-700" : "text-slate-500"}>{caps[key] ? "可以" : "不可以"}{label}</li>
        ))}
      </ul>
      {canLogout && role !== "anonymous" && <button type="button" className={`${SECONDARY} mt-8`} onClick={onLogout}>退出登录</button>}
    </section>
  );
}
