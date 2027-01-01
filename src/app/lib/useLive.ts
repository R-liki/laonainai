"use client";
// M6 页面共用: 每秒轮询兜底 + /api/events/stream(SSE) 事件到达立即刷新(与 /family 同一模式, 告警到页面 ≤ 1 s)。
// 401 / 403(未登录或角色不足)时 denied = true, 页面据此引导去 /login; 某一路径请求失败时保留上一次的数据, 不闪空。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, getToken, type Json } from "./api";

export interface LiveError { path: string; code?: string; status?: number; message?: string }
export interface Live<T extends readonly string[]> {
  data: Partial<Record<T[number], Json>>;
  error: LiveError | null;
  denied: boolean;
  connected: boolean;
  refreshing: boolean;
  refresh: () => Promise<void>;
}

const SSE_TYPES = ["alert", "emergency_call", "notification", "say", "task"] as const;
export const SSE_RETRY_MS = 30_000; // SSE 被服务端拒绝(非 200)后的重试间隔
/** EventSource.CLOSED(HTML 规范里的固定值: 0 CONNECTING / 1 OPEN / 2 CLOSED); 不直接引用全局, 便于不用浏览器就能测 */
const EVENT_SOURCE_CLOSED = 2;

/** 浏览器 EventSource 里本逻辑用到的部分(单测用假的)。三个 on* 只赋值不调用, 类型放宽到 unknown 以兼容 DOM 的 (this, ev) 处理器签名 */
export interface EventSourceLike {
  readyState: number;
  onopen: unknown;
  onerror: unknown;
  onmessage: unknown;
  addEventListener(type: string, listener: () => void): void;
  close(): void;
}

export interface EventStreamOptions {
  /** 建一条连接; 每次重试都会重新调用(重新取令牌) */
  create: () => EventSourceLike;
  /** 关注的事件类型: 到达即 onMessage(另有不带类型的 message) */
  types: readonly string[];
  onMessage: () => void;
  /** 连上(true) / 断开(false) */
  onUp?: (up: boolean) => void;
  retryMs?: number;
}

/** SSE 连接 + 重连(不依赖 React / DOM, useLive 与 /family 共用; 单测在 tests/live_stream.test.ts)。
 *  浏览器对非 200 的 SSE 响应(令牌错 401、封禁 429、服务没起)只会报一次 error 然后永久 CLOSED、不会自己重连: 那种情况 retryMs 后再试一次;
 *  短暂断线(浏览器自己会重连的 CONNECTING)不插手。create 抛异常(浏览器不支持 SSE / 读不了令牌)→ 只靠轮询, 不重试。
 *  返回 disconnect(): 清掉还没触发的重试定时器并关连接, 之后不再重连。 */
export function openEventStream(opts: EventStreamOptions): () => void {
  const { create, types, onMessage, onUp, retryMs = SSE_RETRY_MS } = opts;
  let es: EventSourceLike | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const connect = () => {
    if (stopped) return;
    try {
      const src = create();
      es = src;
      src.onopen = () => onUp?.(true);
      src.onerror = () => {
        onUp?.(false);
        if (stopped || src.readyState !== EVENT_SOURCE_CLOSED) return;
        src.close();
        es = null;
        retry = setTimeout(connect, retryMs);
      };
      src.onmessage = onMessage;
      for (const type of types) src.addEventListener(type, onMessage);
    } catch {
      es = null; // 浏览器不支持 SSE(或建不出连接): 只靠轮询, connected 保持 false
    }
  };
  connect();
  return () => {
    stopped = true;
    if (retry) clearTimeout(retry);
    es?.close();
  };
}

export function useLive<T extends readonly string[]>(paths: T, opts: { intervalMs?: number; sse?: boolean; gate?: readonly string[] } = {}): Live<T> {
  const key = paths.join("|");
  const list = useMemo(() => (key ? key.split("|") : []) as readonly T[number][], [key]);
  const [data, setData] = useState<Partial<Record<T[number], Json>>>({});
  const [error, setError] = useState<LiveError | null>(null);
  const [connected, setConnected] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const busy = useRef(false);
  const again = useRef(false); // 刷新进行中又来了请求(如点击后的手动刷新): 结束后补跑一次, 不直接丢弃

  const refresh = useCallback(async () => {
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    setRefreshing(true);
    try {
      const results = await Promise.all(list.map(async (p) => [p, await api(p)] as const));
      let err: LiveError | null = null;
      for (const [p, r] of results) if (!r.ok) err ??= { path: p, code: r.code, status: r.status, message: r.message };
      setData((prev) => {
        const next = { ...prev };
        for (const [p, r] of results) if (r.ok) next[p as T[number]] = r;
        return next;
      });
      setError(err);
    } finally {
      busy.current = false;
      setRefreshing(false);
      if (again.current) {
        again.current = false;
        void refresh();
      }
    }
  }, [list]);

  // SSE 带不了请求头: 配置了令牌时用查询参数带上(服务端只对 events/stream 认它); 被拒绝就退回纯轮询(30 s 后再试, 见 openEventStream)
  const intervalMs = opts.intervalMs ?? 1000;
  const sse = opts.sse !== false;
  useEffect(() => {
    // 首次刷新放到下一个宏任务里: useEffect 里不能同步 setState(react-hooks/set-state-in-effect)
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), intervalMs);
    const disconnect = sse && typeof EventSource !== "undefined"
      ? openEventStream({
        create: () => {
          const t = getToken();
          return new EventSource(`/api/events/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`);
        },
        types: SSE_TYPES,
        onMessage: () => void refresh(),
        onUp: setConnected,
      })
      : () => {};
    return () => {
      disconnect();
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [refresh, intervalMs, sse]);

  // 401 / 403 既看业务 code, 也看 HTTP 状态(非 JSON 的 401/403 没有 code); 取第一条失败路径的结论
  const denied = useMemo(() => !!error && (error.code === "unauthorized" || error.code === "forbidden" || error.status === 401 || error.status === 403), [error]);
  return { data, error, denied, connected, refreshing, refresh };
}
