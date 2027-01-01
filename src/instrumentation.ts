// 服务启动后每 500 ms 推进一次引擎(仅 realtime 时钟), 这样超时升级不依赖有人访问接口。
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs" || process.env.NEXT_PHASE === "phase-production-build") return;
  const { startTicker } = await import("./server/ticker");
  startTicker();
}
