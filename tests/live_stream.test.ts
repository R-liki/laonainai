// useLive 的 SSE 重连逻辑 openEventStream(src/app/lib/useLive.ts): 假的 EventSource + 假定时器, 不需要浏览器 / 数据库。
//   npx vitest run tests/live_stream.test.ts
// 模拟的是浏览器的行为(HTML 规范): 非 200 的响应 → readyState = CLOSED 且只报一次 error, 不会自己重连;
// 网络断线 → CONNECTING, 浏览器自己会重连。close() 之后不再派发任何事件。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openEventStream, SSE_RETRY_MS } from "@/app/lib/useLive";

class FakeEventSource {
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: (() => void) | null = null;
  listeners = new Map<string, (() => void)[]>();
  closed = false;
  constructor(public url: string) { FakeEventSource.instances.push(this); }
  addEventListener(type: string, fn: () => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
  close() { this.closed = true; this.readyState = 2; }
  /** 服务端拒绝(非 200): 浏览器把流置为 CLOSED 并报一次 error */
  rejected() { this.readyState = 2; this.onerror?.(); }
  /** 网络断线: CONNECTING, 浏览器自己会重连 */
  dropped() { this.readyState = 0; this.onerror?.(); }
  opened() { this.readyState = 1; this.onopen?.(); }
  /** 到一条事件: 带类型走 addEventListener, 不带类型走 onmessage */
  emit(type?: string) { if (type) (this.listeners.get(type) ?? []).forEach((f) => f()); else this.onmessage?.(); }
  static reset() { FakeEventSource.instances = []; }
}

/** 建连接的工厂: 记下每次的序号(每次重连都会重新调用 = 重新取令牌) */
function makeCreate() {
  const created: string[] = [];
  const create = () => { const src = new FakeEventSource(`/api/events/stream#${created.length}`); created.push(src.url); return src; };
  return { created, create };
}
const latest = () => FakeEventSource.instances.at(-1)!;

beforeEach(() => { vi.useFakeTimers(); FakeEventSource.reset(); });
afterEach(() => { vi.useRealTimers(); });

describe("openEventStream: SSE 被非 200 拒绝后 30 s 重试一次, 断线不插手, 断开时不留定时器、不再重连", () => {
  it("CLOSED(401 / 429 / 非 200): 29.999 s 不动, 满 30 s 恰好重建一条连接(旧的已关); 新连接到期再被拒 → 再隔 30 s 再试", () => {
    const { created, create } = makeCreate();
    const ups: boolean[] = [];
    const disconnect = openEventStream({ create, types: ["task"], onMessage: () => {}, onUp: (u) => ups.push(u) });
    expect(created).toHaveLength(1);
    latest().opened();
    latest().rejected();
    expect(ups).toEqual([true, false]);
    vi.advanceTimersByTime(SSE_RETRY_MS - 1);
    expect(created).toHaveLength(1); // 不到 30 s 不重连
    vi.advanceTimersByTime(1);
    expect(created).toHaveLength(2); // 恰好一条, 不会两条(重复连接)
    expect(FakeEventSource.instances[0].closed).toBe(true);
    for (let round = 0; round < 3; round++) { // 反复被拒也只保持"每 30 s 一条", 不累积
      latest().rejected();
      vi.advanceTimersByTime(SSE_RETRY_MS);
      expect(created).toHaveLength(3 + round);
      expect(FakeEventSource.instances.filter((s) => !s.closed)).toHaveLength(1);
    }
    disconnect();
    expect(latest().closed).toBe(true);
  });

  it("CONNECTING(短暂断线, 浏览器自己会重连): 不自己排重试 —— 重新连上时 onUp(true)", () => {
    const { created, create } = makeCreate();
    const ups: boolean[] = [];
    const disconnect = openEventStream({ create, types: ["say"], onMessage: () => {}, onUp: (u) => ups.push(u) });
    latest().opened();
    latest().dropped();
    vi.advanceTimersByTime(SSE_RETRY_MS * 10);
    expect(created).toHaveLength(1); // 没有多余连接
    expect(FakeEventSource.instances[0].closed).toBe(false); // 浏览器的重连还在这条上
    latest().opened();
    expect(ups).toEqual([true, false, true]);
    disconnect();
  });

  it("disconnect(): 当场清掉还没触发的重试定时器、关连接; 之后哪怕旧连接再报 error 也不再排重试(不留定时器, 不靠 stopped 兜底)", () => {
    const { created, create } = makeCreate();
    const disconnect = openEventStream({ create, types: [], onMessage: () => {} });
    latest().rejected(); // 已排了一个 30 s 后的重试
    expect(vi.getTimerCount()).toBe(1);
    disconnect();
    expect(vi.getTimerCount()).toBe(0); // 当场清掉, 不是等它 30 s 后空跑一次
    expect(latest().closed).toBe(true);
    FakeEventSource.instances[0].onerror?.(); // 晚到的一次 error: stopped 之后不排重试
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(SSE_RETRY_MS * 100);
    expect(created).toHaveLength(1); // 始终只有最初那一条连接
    expect(vi.getTimerCount()).toBe(0);
  });

  it("create 抛异常(浏览器不支持 SSE / 读不了令牌): 不抛出、不重试, 轮询兜底不受影响", () => {
    const create = vi.fn(() => { throw new Error("no EventSource"); });
    const disconnect = openEventStream({ create, types: ["task"], onMessage: () => {} });
    expect(() => disconnect()).not.toThrow();
    vi.advanceTimersByTime(SSE_RETRY_MS * 100);
    expect(create).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("事件到达即 onMessage: 不带类型的 message 与关注的类型各算一次; 没关注的类型不触发", () => {
    const { create } = makeCreate();
    const onMessage = vi.fn();
    const disconnect = openEventStream({ create, types: ["say", "task", "alert"], onMessage });
    latest().emit();
    latest().emit("task");
    latest().emit("say");
    latest().emit("alert");
    latest().emit("emergency_call"); // 没关注
    expect(onMessage).toHaveBeenCalledTimes(4);
    disconnect();
  });

  it("重试时重新调用 create(重新取令牌): 第一次带旧令牌, 重连时读到新令牌", () => {
    let token = "old";
    const urls: string[] = [];
    const create = () => { const src = new FakeEventSource(`/api/events/stream?token=${token}`); urls.push(src.url); return src; };
    const disconnect = openEventStream({ create, types: [], onMessage: () => {} });
    latest().rejected(); // 旧令牌被拒
    token = "new";
    vi.advanceTimersByTime(SSE_RETRY_MS);
    expect(urls).toEqual(["/api/events/stream?token=old", "/api/events/stream?token=new"]);
    disconnect();
  });

  it("retryMs 可调: /family 之外的页面缺省 30 s; 自定义 5 s 时 5 s 后重连", () => {
    const { created, create } = makeCreate();
    const disconnect = openEventStream({ create, types: [], onMessage: () => {}, retryMs: 5_000 });
    latest().rejected();
    vi.advanceTimersByTime(4_999);
    expect(created).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(created).toHaveLength(2);
    disconnect();
  });
});
