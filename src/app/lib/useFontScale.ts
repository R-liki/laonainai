"use client";
// 适老化大字(M6): 整页按根字号缩放(Tailwind 的尺寸都是 rem, 调 <html> 的 font-size 即整体放大)。
// 比例存 localStorage, 1.0–1.6, 步进 0.1; 默认 1.0。
import { useCallback, useEffect, useState } from "react";

const KEY = "home_care_font_scale";
const MIN = 1;
const MAX = 1.6;
const BASE_PX = 16;

export function clampScale(s: number) {
  return Math.min(MAX, Math.max(MIN, Math.round(s * 10) / 10));
}
export function readFontScale(): number {
  try {
    const v = Number(localStorage.getItem(KEY));
    return Number.isFinite(v) && v >= MIN && v <= MAX ? clampScale(v) : MIN;
  } catch {
    return MIN;
  }
}
export function applyFontScale(s: number) {
  document.documentElement.style.fontSize = `${Math.round(BASE_PX * s)}px`;
}
export const resetFontScale = () => {
  try {
    localStorage.removeItem(KEY);
  } catch {
    /* 隐私模式下忽略 */
  }
};

export function useFontScale(): [number, (s: number) => void] {
  const [scale, setScale] = useState(MIN);
  // 读取 localStorage 只能在客户端挂载后做, 避免服务端 / 客户端渲染不一致; 延后一个宏任务, 不在 effect 里同步 setState
  useEffect(() => {
    const t = setTimeout(() => setScale(readFontScale()), 0);
    return () => clearTimeout(t);
  }, []);
  useEffect(() => applyFontScale(scale), [scale]);
  const update = useCallback((s: number) => {
    const next = clampScale(s);
    setScale(next);
    try {
      localStorage.setItem(KEY, String(next));
    } catch {
      /* 隐私模式下忽略 */
    }
  }, []);
  return [scale, update];
}
