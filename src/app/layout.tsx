import type { Metadata } from "next";
import type { ReactNode } from "react";
import "./globals.css";

export const metadata: Metadata = {
  title: "颐护智伴 · 居家养老协助机器人",
  description: "日常物品能取、吃药能确认、异常能升级、过程可追溯。只做提醒、确认与通知，不构成医疗诊断。",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="zh-CN">
      <body className="bg-slate-100 text-slate-900 antialiased">{children}</body>
    </html>
  );
}
