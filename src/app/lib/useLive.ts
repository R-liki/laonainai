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

  // SSE 带不了请求头: 配置了令牌时用查询参数带上(服务端只对 events/stream 认它); 被拒绝就退回纯轮询
  const intervalMs = opts.intervalMs ?? 1000;
  const sse = opts.sse !== false;
  useEffect(() => {
    // 首次刷新放到下一个宏任务里: useEffect 里不能同步 setState(react-hooks/set-state-in-effect)
    const first = setTimeout(() => void refresh(), 0);
    const timer = setInterval(() => void refresh(), intervalMs);
    let es: EventSource | null = null;
    if (sse && typeof EventSource !== "undefined") {
      try {
        const t = getToken();
        es = new EventSource(`/api/events/stream${t ? `?token=${encodeURIComponent(t)}` : ""}`);
        es.onopen = () => setConnected(true);
        es.onerror = () => setConnected(false);
        es.onmessage = () => void refresh();
        for (const type of SSE_TYPES) es.addEventListener(type, () => void refresh());
      } catch {
        /* 浏览器不支持 SSE 时只靠轮询(connected 保持 false) */
      }
    }
    return () => {
      clearTimeout(first);
      clearInterval(timer);
      es?.close();
    };
  }, [refresh, intervalMs, sse]);

  // 401 / 403 既看业务 code, 也看 HTTP 状态(非 JSON 的 401/403 没有 code)
  // gate: 只有列出的路径的 401 / 403 才算 denied(同一订阅里混有更高角色的接口时用, 如家属页面里的 vitals); 默认全部路径
  const gate = opts.gate;
  const denied = useMemo(() => !!error && (gate ?? list).includes(error.path) && (error.code === "unauthorized" || error.code === "forbidden" || error.status === 401 || error.status === 403), [error, list, gate]);
  return { data, error, denied, connected, refreshing, refresh };
}

