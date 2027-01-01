#!/usr/bin/env python3
"""采集运行中后端的实测指标, 写成 markdown 表(只读 GET, 仅标准库, 不改任何数据)。

    python3 tools/collect_metrics.py                       # → docs/evidence/metrics_cloud.txt
    python3 tools/collect_metrics.py --label vm --json    # → docs/evidence/metrics_vm.txt + 同名 .json
    python3 tools/collect_metrics.py --out /tmp/m.txt     # 指定文件; --out - 只打到标准输出

环境变量: HOME_CARE_URL(默认 http://127.0.0.1:3000)、HOME_CARE_API_TOKEN(存在则带请求头 x-api-key)。
取数接口(全部只读 GET): /api/metrics /api/summary /api/patrol/reports /api/state /api/tasks /api/alerts;
单个接口失败不影响其它接口, 失败项写“未取到: <原因>”。
只记录接口返回的数值: 空值写“暂无”, 服务端自己标“待测”的照抄; 脚本不补算、不生成任何数字。
标 [统计] 的行是脚本对接口返回条目的计数, 标 [换算] 的只是单位换算(比例 → 百分数)。
来源只写 host:port(回环地址写“本机(...)”), 不记录完整 URL 与令牌。
"""
from __future__ import annotations

import argparse
import dataclasses
import json
import os
import re
import socket
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_URL = "http://127.0.0.1:3000"
DEFAULT_LABEL = "cloud"  # cloud = 云端沙箱测得; 本机虚拟机可用 --label vm
TIMEOUT_S = 5.0
MAX_ROWS = 10  # 列表类接口最多列多少条
CELL_MAX = 300  # 单个单元格最长字符数(过长说明文案截断)
EMPTY = "暂无"
LOOPBACK = {"127.0.0.1", "localhost", "::1", "0.0.0.0", "::"}
LABEL_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]*")

# (接口路径, 说明) —— 全部只读 GET
ENDPOINTS = [
    ("metrics", "实测指标(本轮; 服务端口径为后端仿真执行器)"),
    ("summary", "子女端当日摘要(本轮)"),
    ("patrol/reports", "最近巡检报告: 到点率 / 平均到位误差 / 手环在线率等"),
    ("state", "总览: 执行器模式 / 进行中任务 / 队列 / 手环 / 告警"),
    ("tasks", "任务历史"),
    ("alerts", "告警列表"),
]
NAV_LABEL = {"sim": "sim(后端仿真执行器)", "external": "external(外部执行器, 如 ROS 桥)"}
REPORT_SOURCE = {"sim": "后端仿真(sim)", "external": "外部执行器(external)"}


class Parser(argparse.ArgumentParser):
    """参数错误用 64 退出, 与“连不上服务”的 2 区分开。"""

    def error(self, message: str) -> None:  # type: ignore[override]
        self.print_usage(sys.stderr)
        self.exit(64, f"{self.prog}: 参数错误: {message}\n")


@dataclasses.dataclass
class Result:
    path: str
    status: int | None = None
    ms: float | None = None
    body: object = None
    error: str | None = None
    level: str = "ok"  # ok | http | net | parse

    @property
    def ok(self) -> bool:
        return self.level == "ok"

    def text(self) -> str:
        return "已取到" if self.ok else f"未取到: {self.error}"


# ---------- 取数 ----------


def http_reason(code: int, raw: bytes, scrub) -> str:
    if code in (401, 403):
        base = f"需要令牌(HTTP {code}: 未带令牌或角色不够, 请设置 HOME_CARE_API_TOKEN)"
    elif code == 404:
        base = "接口不存在(HTTP 404: 服务可能是旧构建)"
    elif code == 405:
        base = "方法不被允许(HTTP 405)"
    elif code == 429:
        base = "请求过多(HTTP 429)"
    elif code >= 500:
        base = f"服务端错误(HTTP {code})"
    else:
        base = f"HTTP {code}"
    try:  # 服务端的说明文案(不含我们的地址)
        msg = json.loads(raw.decode("utf-8")).get("message")
        if isinstance(msg, str) and msg:
            return scrub(f"{base}: {msg[:CELL_MAX]}")
    except Exception:  # noqa: BLE001 - 说明文案可有可无
        pass
    return base


def net_reason(reason: object, timeout: float) -> str:
    if isinstance(reason, (TimeoutError, socket.timeout)):
        return f"连接超时(>{timeout:g} s 无响应)"
    text = str(reason)
    if "Connection refused" in text or "Errno 111" in text:
        return "连接被拒绝(服务未启动或端口不对)"
    if "Errno -2" in text or "getaddrinfo" in text or "Name or service" in text:
        return "主机名解析失败"
    if "Network is unreachable" in text:
        return "网络不可达"
    if "No route to host" in text:
        return "路由不可达"
    return f"连接失败({text})"


def fetch(base: str, path: str, headers: dict, timeout: float) -> Result:
    """单个 GET; 任何失败都变成 Result.error, 不抛出、不影响其它接口。"""
    def scrub(s: str) -> str:  # 不让完整地址进报告
        return s.replace(base, "<url>")

    t0 = time.monotonic()
    req = urllib.request.Request(f"{base}/api/{path}", headers={**headers, "accept": "application/json"}, method="GET")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            status, raw = res.status, res.read()
    except urllib.error.HTTPError as err:
        try:
            raw = err.read()
        except Exception:  # noqa: BLE001
            raw = b""
        finally:
            err.close()
        return Result(path, err.code, (time.monotonic() - t0) * 1000, None, http_reason(err.code, raw, scrub), "http")
    except urllib.error.URLError as err:
        return Result(path, None, (time.monotonic() - t0) * 1000, None, scrub(net_reason(err.reason, timeout)), "net")
    except (TimeoutError, socket.timeout):  # 读响应体时超时
        return Result(path, None, (time.monotonic() - t0) * 1000, None, f"连接超时(>{timeout:g} s 无响应)", "net")
    except OSError as err:  # 连接被重置 / 中途断开等
        return Result(path, None, (time.monotonic() - t0) * 1000, None, f"连接中断({type(err).__name__})", "net")
    except Exception as err:  # noqa: BLE001 - 只记异常类型, 不记可能含地址的原文
        return Result(path, None, (time.monotonic() - t0) * 1000, None, f"请求失败({type(err).__name__})", "net")
    ms = (time.monotonic() - t0) * 1000
    try:
        body = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return Result(path, status, ms, None, "响应不是合法 JSON(可能是页面或旧构建)", "parse")
    if isinstance(body, dict) and body.get("ok") is False:
        return Result(path, status, ms, body, scrub(f"接口返回 ok:false(code={body.get('code') or '无'})"), "http")
    return Result(path, status, ms, body, None, "ok")


# ---------- 格式化(只转述接口原值, 不产生新数值) ----------


def fmt(v: object) -> str:
    """标量 → 文本; None / 空 → 暂无。数字原样, 不四舍五入、不补 0。"""
    if v is None:
        return EMPTY
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (int, str)):
        s = str(v)
    elif isinstance(v, float):
        s = repr(v)
    else:
        s = json.dumps(v, ensure_ascii=False) if v else EMPTY
    return " ".join(s.split()) or EMPTY


def cell(v: object) -> str:
    s = fmt(v)
    if len(s) > CELL_MAX:
        s = s[:CELL_MAX] + "…"
    return s.replace("|", "\\|").replace("\n", " ")


def table(headers: list[str], rows: list[list]) -> list[str]:
    return ["| " + " | ".join(headers) + " |", "|" + "---|" * len(headers)] + ["| " + " | ".join(cell(x) for x in row) + " |" for row in rows]


def pct(v: object) -> str:
    """0–1 的比例 → 百分数, 并保留原值; 其它原样。"""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        return f"{v * 100:.1f}% (原值 {v!r})"
    return fmt(v)


def ratio(a: object, b: object) -> str:
    """到达/目标 这类计数: a/b, 两者都是整数且 b>0 时附百分数。"""
    if isinstance(a, int) and isinstance(b, int) and not isinstance(a, bool) and not isinstance(b, bool) and b > 0:
        return f"{a}/{b} ({a / b * 100:.1f}%)"
    return f"{fmt(a)}/{fmt(b)}"


def iso_ms(v: object) -> str:
    """巡检报告里的毫秒时间戳 → ISO 8601(UTC); 其它原样。"""
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        try:
            return datetime.fromtimestamp(v / 1000, tz=timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")
        except (OverflowError, OSError, ValueError):
            return fmt(v)
    return fmt(v)


def d(x: object, key: str) -> dict:
    """x[key] 若是 dict 就返回, 否则空 dict(字段缺失 / 旧构建都不报错)。"""
    v = x.get(key) if isinstance(x, dict) else None
    return v if isinstance(v, dict) else {}


def lst(x: object, key: str) -> list | None:
    v = x.get(key) if isinstance(x, dict) else None
    return v if isinstance(v, list) else None


def dicts(items: list) -> list[dict]:
    return [x for x in items if isinstance(x, dict)]


def count_or_empty(x: object, key: str) -> str:
    v = lst(x, key)
    return str(len(v)) if v is not None else EMPTY


def flatten(obj: object, prefix: str = "") -> list[list]:
    """JSON 叶子 → [字段路径, 值]; 非空对象列表只给条数(由各节单独列表)。"""
    if isinstance(obj, dict):
        rows: list[list] = []
        for k, v in obj.items():
            rows += flatten(v, f"{prefix}.{k}" if prefix else str(k))
        return rows
    if isinstance(obj, list) and obj and all(isinstance(x, dict) for x in obj):
        return [[prefix or "(列表)", f"[统计] {len(obj)} 条, 见下表"]]
    return [[prefix, obj]]


def breakdown(items: list[dict], keys: list[str]) -> list[list]:
    counts: dict[tuple, int] = {}
    for x in items:
        k = tuple(fmt(x.get(f)) for f in keys)
        counts[k] = counts.get(k, 0) + 1
    return [[*k, n] for k, n in sorted(counts.items())]


# ---------- 各接口小节 ----------


def section_metrics(r: Result, out: list[str]) -> None:
    body = r.body if isinstance(r.body, dict) else {}
    out += table(["字段", "值"], flatten(body))
    derived = []
    for key, label in (("patrolReachRate", "巡检到点率"), ("fetchDeliverRate", "取物送达率")):
        item = d(body, key)
        v = item.get("value")
        if isinstance(v, (int, float)) and not isinstance(v, bool):
            derived.append([f"{key} [换算]", f"{label} = {pct(v)}; ok {fmt(item.get('ok'))} / n {fmt(item.get('n'))}"])
    if derived:
        out += ["", "换算(只是把 0–1 的比例写成百分数, 不新增数据):", ""] + table(["字段", "值"], derived)


def section_summary(r: Result, out: list[str]) -> None:
    body = r.body if isinstance(r.body, dict) else {}
    elders = lst(body, "elders")
    out += table(["字段", "值"], flatten({k: v for k, v in body.items() if k != "elders"}))
    if not elders:
        why = "响应里没有 elders 列表" if elders is None else "空列表"
        out += ["", f"按老人: {EMPTY}({why})"]
        return
    rows = [[e.get("elderId"), e.get("medReminders"), e.get("medConfirmed"), e.get("medNeedFollowUp"), e.get("vitalAlerts"), e.get("openAlerts")] for e in dicts(elders)]
    out += ["", "按老人(只含编号, 不含称呼):", ""] + table(["老人", "服药提醒次数", "已确认", "需跟进", "读数异常告警", "尚未恢复"], rows)


def section_reports(r: Result, out: list[str]) -> None:
    items = lst(r.body, "items")
    if items is None:
        out += [f"{EMPTY}(响应里没有 items 列表)"]
        return
    if not items:
        out += [f"{EMPTY}(本轮没有巡检报告; 一圈巡检走完才会生成)"]
        return
    reports = dicts(items)
    note = f"共 [统计] {len(reports)} 份" + (f", 只列最近 {MAX_ROWS} 份" if len(reports) > MAX_ROWS else "") + "。到点率 = 到达 / 目标; 误差单位 m; 手环在线率为服务端原值换算。"
    rows = [
        [
            x.get("id"), REPORT_SOURCE.get(x.get("source"), fmt(x.get("source"))), x.get("status"),
            ratio(x.get("lapsCompleted"), x.get("lapsRequested")), ratio(x.get("arrivals"), x.get("targets")),
            x.get("avgArrivalErrorM"), pct(x.get("braceletOnlineRate")), x.get("durationS"),
            f"{fmt(x.get('interrupted'))}/{fmt(x.get('resumed'))}", f"{fmt(x.get('failedPoints'))} / 重试 {fmt(x.get('retries'))}",
            iso_ms(x.get("startedAt")),
        ]
        for x in reports[:MAX_ROWS]
    ]
    out += [note, ""] + table(
        ["报告", "数据来源", "状态", "圈数(完成/请求) [换算]", "到达/目标(到点率) [换算]", "平均到位误差(m)", "手环在线率 [换算]", "用时(s)", "打断/恢复", "失败点 / 重试", "开始时间"],
        rows,
    )
    out += ["", "“数据来源 = 后端仿真(sim)”的报告不能当作 Gazebo / 实机数据(见 docs/metrics.md)。"]


def section_state(r: Result, out: list[str]) -> None:
    s = r.body if isinstance(r.body, dict) else {}
    robot, clock = d(s, "robot"), d(s, "clock")
    act, queue, elders = s.get("activeTask"), lst(s, "queue"), lst(s, "elders")
    if isinstance(act, dict):
        active = " / ".join(fmt(act.get(k)) for k in ("kind", "status", "phase")) + f" (taskId {fmt(act.get('taskId'))})"
    else:
        active = f"{EMPTY}(无进行中任务)"
    if queue is None:
        q = EMPTY
    elif queue:
        q = f"[统计] {len(queue)} 个: " + ", ".join(f"{fmt(t.get('kind'))}:{fmt(t.get('status'))}/{fmt(t.get('phase'))}" for t in dicts(queue))
    else:
        q = f"{EMPTY}(队列为空)"
    rows = [
        ["run", s.get("run")],
        ["clock.mode", clock.get("mode")],
        ["clock.now", clock.get("now")],
        ["robot.navMode", NAV_LABEL.get(robot.get("navMode"), fmt(robot.get("navMode")))],
        ["robot.location", robot.get("location")],
        ["robot.pose", robot.get("pose")],
        ["robot.batteryPct", robot.get("batteryPct")],
        ["robot.estop", robot.get("estop")],
        ["robot.arm / holding / tray", f"{fmt(robot.get('arm'))} / {fmt(robot.get('holding'))} / {fmt(robot.get('tray'))}"],
        ["robot.action", robot.get("action")],
        ["screen.title", d(s, "screen").get("title")],
        ["lastSay", s.get("lastSay")],
        ["activeTask(进行中任务)", active],
        ["queue(队列)", q],
        ["medPending(待确认服药) [统计]", count_or_empty(s, "medPending")],
        ["alerts(当前告警) [统计]", count_or_empty(s, "alerts")],
        ["emergencyCalls(紧急呼叫) [统计]", count_or_empty(s, "emergencyCalls")],
        ["person(人体检测)", s.get("person")],
        ["disclaimer", s.get("disclaimer")],
    ]
    out += table(["字段", "值"], rows)
    if elders:
        out += ["", "老人手环(只含编号, 默认不请求称呼):", ""] + table(
            ["老人", "设备", "手环在线", "心率", "血氧", "电量", "佩戴", "数据来源", "健康状态", "设备问题", "当前告警"],
            [
                [
                    e.get("elderId"), e.get("deviceId"), d(e, "bracelet").get("online"), d(e, "bracelet").get("hr"), d(e, "bracelet").get("spo2"),
                    d(e, "bracelet").get("batteryPct"), d(e, "bracelet").get("wearing"), d(e, "bracelet").get("source"),
                    d(e, "health").get("state"), d(e, "health").get("deviceIssue"), d(e, "health").get("alertId"),
                ]
                for e in dicts(elders)
            ],
        )


def section_tasks(r: Result, out: list[str]) -> None:
    items = lst(r.body, "items")
    if items is None:
        out += [f"{EMPTY}(响应里没有 items 列表)"]
        return
    tasks = dicts(items)
    if not tasks:
        out += [f"{EMPTY}(本轮没有任务记录)"]
        return
    note = f", 只列最近 {MAX_ROWS} 条" if len(tasks) > MAX_ROWS else ""
    out += [f"任务总数: [统计] {len(tasks)} 条", "", "按类型 × 状态:", ""] + table(["类型", "状态", "条数 [统计]"], breakdown(tasks, ["kind", "state"]))
    out += ["", f"最近任务(服务端按创建时间倒序{note}):", ""] + table(
        ["taskId", "类型", "状态", "阶段", "优先级", "重试", "创建", "开始", "结束", "结果"],
        [[x.get("taskId"), x.get("kind"), x.get("state"), x.get("phase"), x.get("priority"), x.get("retryCount"), x.get("createdAt"), x.get("startedAt"), x.get("finishedAt"), x.get("result")] for x in tasks[:MAX_ROWS]],
    )


def section_alerts(r: Result, out: list[str]) -> None:
    items = lst(r.body, "items")
    if items is None:
        out += [f"{EMPTY}(响应里没有 items 列表)"]
        return
    alerts = dicts(items)
    if not alerts:
        out += [f"{EMPTY}(本轮没有告警记录)"]
        return
    note = f", 只列最近 {MAX_ROWS} 条" if len(alerts) > MAX_ROWS else ""
    out += [f"告警总数: [统计] {len(alerts)} 条", "", "按类型 × 状态:", ""] + table(["类型", "状态", "条数 [统计]"], breakdown(alerts, ["type", "state"]))
    out += ["", f"最近告警(服务端按开始时间倒序{note}):", ""] + table(
        ["alertId", "老人", "类型", "级别", "状态", "开始", "确认时间", "确认来源", "升级", "恢复"],
        [[x.get("alertId"), x.get("elderId"), x.get("type"), x.get("level"), x.get("state"), x.get("startedAt"), x.get("ackedAt"), x.get("ackSource"), x.get("escalatedAt"), x.get("resolvedAt")] for x in alerts[:MAX_ROWS]],
    )


SECTIONS = {"metrics": section_metrics, "summary": section_summary, "patrol/reports": section_reports, "state": section_state, "tasks": section_tasks, "alerts": section_alerts}


# ---------- 汇总 ----------


def source_label(url: str) -> str:
    """只取 host:port; 回环地址写“本机(...)”。绝不输出 scheme / 路径 / 用户名 / 查询串。"""
    u = urllib.parse.urlsplit(url)
    host = u.hostname or ""
    port = u.port
    hp = (f"[{host}]:{port}" if ":" in host else f"{host}:{port}") if port is not None else host
    return f"本机({hp})" if host in LOOPBACK else hp


def run_label(by: dict[str, Result]) -> str:
    """运行轮次: 取 state / summary 的 run 与 metrics 的 scope; 不一致时逐个列出。"""
    parts = []
    for p, key in (("state", "run"), ("summary", "run"), ("metrics", "scope")):
        r = by[p]
        if r.ok and isinstance(r.body, dict):
            v = fmt(r.body.get(key))
            if key == "scope" and isinstance(v, str) and v.startswith("run-"):
                v = v[4:]  # metrics 的 scope 写作 run-<n>, 与 run 对齐
            parts.append((p, v))
    if not parts:
        return EMPTY
    values = {v for _, v in parts}
    if len(values) == 1:
        return f"{parts[0][1]} ({', '.join(p for p, _ in parts)})"
    return "; ".join(f"{p}={v}" for p, v in parts)


def build_markdown(label: str, collected_at: str, source: str, results: list[Result], token_sent: bool, unreachable_reason: str | None) -> str:
    by = {r.path: r for r in results}
    state = by["state"]
    nav = d(state.body, "robot").get("navMode") if state.ok else None
    L = [
        f"# 实测指标采集 · {label}",
        "",
        f"- 采集时间: {collected_at}(ISO 8601)",
        f"- 来源: {source}(只记录 host:port, 不记录完整 URL 与令牌)",
        f"- 运行轮次(run): {run_label(by)}",
        f"- 执行器模式: {NAV_LABEL.get(nav, fmt(nav))}",
        f"- 令牌: {'已带(x-api-key)' if token_sent else '未设置 HOME_CARE_API_TOKEN(匿名请求; 演示模式下即管理员, 强制模式下会 401)'}",
        "- 说明: 所有数值来自接口返回; 空值写“暂无”, 服务端自己标“待测”的照抄; [统计] = 脚本对返回条目的计数, [换算] = 单位换算。脚本不补算、不生成任何数字。",
        "- 采集脚本: tools/collect_metrics.py(只读 GET, 不改任何数据)",
        "",
        "## 接口结果一览",
        "",
    ]
    if unreachable_reason:
        L += [f"**连不上服务: {unreachable_reason}** —— 未写入任何数值。", ""]
    L += table(["接口", "HTTP", "用时(ms)", "结果"], [[f"GET /api/{p}", by[p].status, f"{by[p].ms:.0f}" if by[p].ms is not None else EMPTY, by[p].text()] for p, _ in ENDPOINTS])
    for p, title in ENDPOINTS:
        L += ["", f"## GET /api/{p} — {title}", ""]
        r = by[p]
        if r.ok:
            SECTIONS[p](r, L)
        else:
            L += [r.text()]
    L += ["", "---", "以上为接口返回的实测值; “后端仿真执行器”口径的数值不能当作 Gazebo / 实机数据写进对外材料(见 docs/metrics.md)。"]
    return "\n".join(L) + "\n"


def write_out(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    ap = Parser(prog="collect_metrics.py", description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter, epilog="退出码: 0 至少取到一个接口(全部取到或部分取到) · 1 --strict 时任一接口未取到, 或一个接口都没取到 · 2 连不上服务 · 3 输出文件写不了 · 64 参数错误")
    ap.add_argument("--url", "--base", dest="url", default=os.environ.get("HOME_CARE_URL") or DEFAULT_URL, help="后端地址; 默认取环境变量 HOME_CARE_URL, 未设置则 http://127.0.0.1:3000")
    ap.add_argument("--out", default=None, help="markdown 输出文件; 默认 docs/evidence/metrics_<label>.txt(相对仓库根); - = 只打到标准输出")
    ap.add_argument("--label", default=DEFAULT_LABEL, help="文件名后缀与表头标签(默认 cloud = 云端沙箱测得; 本机虚拟机可用 vm)")
    ap.add_argument("--json", action="store_true", help="另存原始响应为同名 .json(含探活 /api/health 的结果)")
    ap.add_argument("--strict", action="store_true", help="任一接口未取到则退出码 1")
    ap.add_argument("--timeout", type=float, default=TIMEOUT_S, help="单个请求超时秒数(默认 5)")
    args = ap.parse_args(argv)

    if not LABEL_RE.fullmatch(args.label):
        ap.error(f"--label 只能含字母、数字、_ . -, 且以字母或数字开头: {args.label!r}")
    u = urllib.parse.urlsplit(args.url)
    if u.scheme not in ("http", "https") or not u.hostname or u.username or u.password:
        ap.error("--url / HOME_CARE_URL 需形如 http(s)://host[:port], 且不含用户名密码")
    if not 0 < args.timeout <= 60:
        ap.error("--timeout 需在 (0, 60] 秒内")
    base = args.url.rstrip("/")
    headers = {}
    token = os.environ.get("HOME_CARE_API_TOKEN")
    if token:
        headers["x-api-key"] = token

    collected_at = datetime.now().astimezone().isoformat(timespec="seconds")
    source = source_label(args.url)
    probe = fetch(base, "health", headers, args.timeout)
    if probe.level == "net":  # 探活都连不上: 不再逐个等超时, 直接记“连不上”
        results = [Result(p, None, None, None, probe.error, "net") for p, _ in ENDPOINTS]
        unreachable_reason = probe.error
    else:
        results = [fetch(base, p, headers, args.timeout) for p, _ in ENDPOINTS]
        unreachable_reason = next((r.error for r in results if r.level == "net"), None) if results and all(r.level == "net" for r in results) else None
    md = build_markdown(args.label, collected_at, source, results, bool(token), unreachable_reason)

    to_stdout = args.out == "-"
    out = Path(args.out) if args.out else Path(__file__).resolve().parent.parent / "docs" / "evidence" / f"metrics_{args.label}.txt"
    try:
        if to_stdout:
            sys.stdout.write(md)
        else:
            write_out(out, md)
        if args.json and not to_stdout:
            jp = out.with_suffix(".json") if out.suffix == ".txt" else out.with_suffix(out.suffix + ".json")
            write_out(jp, json.dumps(
                {
                    "collected_at": collected_at, "label": args.label, "source": source, "token_sent": bool(token),
                    "probe": dataclasses.asdict(probe),
                    "endpoints": {r.path: {"status": r.status, "ms": None if r.ms is None else round(r.ms), "error": r.error, "body": r.body} for r in results},
                },
                ensure_ascii=False, indent=2,
            ) + "\n")
    except OSError as err:
        print(f"输出文件写不了: {type(err).__name__} ({out})", file=sys.stderr)
        return 3

    got = [r for r in results if r.ok]
    print(f"已写入 {'标准输出' if to_stdout else out}(取到 {len(got)}/{len(results)} 个接口; 来源 {source})", file=sys.stderr if to_stdout else sys.stdout)
    if unreachable_reason:
        print(f"连不上服务: {unreachable_reason}", file=sys.stderr)
        return 2
    for r in results:
        if not r.ok:
            print(f"  GET /api/{r.path}: {r.text()}", file=sys.stderr)
    # 一个接口都没取到(多半是令牌不对或服务不匹配): 不算成功; 部分 --strict 才算失败
    return 1 if (args.strict and len(got) < len(results)) or not got else 0


if __name__ == "__main__":
    sys.exit(main())
