#!/usr/bin/env python3
"""三幕演示自动脚本(纯标准库): 按 docs/demo_script.md 的顺序驱动真实后端(实时时钟),
在正确的时机把  [mm:ss] 【画面】… 【口播】…  打到 stdout, 录演示视频 / 现场演示时照着念即可。
【口播】文案全部逐字抄自 docs/demo_script.md, 没有新卖点。

三幕(对应 docs/demo_script.md 的"开场 / 第一幕 / 第三幕"; 文档的第二幕"吃药提醒"不在本脚本内):
  1 开场 · 定点巡检     reset → 开始巡检 → 轮询 /api/patrol/reports 直到本轮报告 done → 打印到点数与用时
  2 第一幕 · 帮我拿遥控器  voice "帮我拿遥控器" → 等 activeTask.phase == confirm → voice "是的" → 等托盘有物(递送中)
                       → 机器人到沙发旁 → voice "拿到了"(模拟老人取走)
  3 第三幕 · 健康异常     sim/band mild → 等 alerts 出现 pending_confirm → 按 --outcome:
                         need     老人说"需要"    → 升级(通知家属 + 呼叫 120)
                         decline  老人说"不需要"  → 不联系任何人
                         silent   老人不说话       → 询问超时 → 拨号倒计时 → 升级
                       最后家属"标记已处理" health/ack(source=caregiver) → sim/band recover

用法:
  python3 tools/demo_autoplay.py                                    # 三幕连跑, 结局 = 需要
  python3 tools/demo_autoplay.py --act 3 --outcome silent           # 只演第三幕, 老人沉默
  python3 tools/demo_autoplay.py --act all --speed 2 --outcome need | tee docs/evidence/demo_autoplay_cloud.txt

参数: --act 1|2|3|all(默认 all)   --speed 1.0|1.5|2.0(只影响脚本自己的等待节奏与提示, 不影响后端时钟)
      --outcome need|decline|silent(第三幕结局, 默认 need; declined 是 decline 的别名)   --lang zh
      --env-label 环境标注(写进输出头几行, 如"云端沙箱"; 也可用环境变量 HOME_CARE_ENV_LABEL)
      --url 服务地址(默认环境变量 HOME_CARE_URL, 否则 http://127.0.0.1:3000)
环境变量: HOME_CARE_URL  HOME_CARE_API_TOKEN(可选; 请求头 x-api-key)  HOME_CARE_ENV_LABEL
失败: 某一步连续 90 s 没有进展, 或接口返回 ok:false → 打印原因并继续下一幕, 结尾汇总通过幕数。
      巡检全程实测约 88 s(4 段导航 + 每点停 3 s), 所以按"每到一个点算一步进展"计, 不是整幕 90 s。
退出码: 0 请求的幕全部通过 / 1 有幕失败 / 2 连不上服务(参数错误也是 2)。
全部是后端仿真(执行器 sim + 模拟手环): "拨打 120"只写一条 emergency_calls 记录, 不会创建任何真实呼叫。
脚本开头与结尾都会 POST /api/reset {"clock":"realtime"}(会清空业务数据)。
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

DEFAULT_URL = "http://127.0.0.1:3000"
STEP_TIMEOUT_S = 90  # 单步超时: 连续 90 s 没有进展
HTTP_TIMEOUT_S = 15


class Unreachable(Exception):
    """连不上服务(连接层失败)。"""


class StepError(Exception):
    """一步失败(超时 / ok:false), 只结束当前这一幕。"""


# 口播: 逐字抄自 docs/demo_script.md(开场·定点巡检 / 第一幕·帮我拿遥控器 / 第三幕·健康异常)
SPEECH = {
    "patrol": "它每到一个点停 3 秒,读一次手环,记一条日志,走完出一份报告。",
    "fetch": "只拿固定位置的指定物品,拿之前先问一句。",
    "ask": "先问老人。",
    "decline": "说不需要,就不联系任何人",
    "need": "说需要,马上通知家属并呼叫 120",
    "silent": "没回应,倒计时结束才联系",
    "end": "全程有记录,家属可以随时停止呼叫。机器人不前往,也不做诊断。",
}


class Backend:
    def __init__(self, base, token):
        self.base = base.rstrip("/")
        self.token = token

    def call(self, path, body=None):
        """GET / POST /api/<path>, 返回 (HTTP 状态, JSON 或 None)。4xx / 5xx 也带回响应体, 由调用方判断。"""
        url = f"{self.base}/api/{path.lstrip('/')}"
        data = None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8")
        headers = {"Accept": "application/json"}
        if data is not None:
            headers["Content-Type"] = "application/json"
        if self.token:
            headers["x-api-key"] = self.token
        req = urllib.request.Request(url, data=data, headers=headers, method="GET" if data is None else "POST")
        try:
            with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_S) as resp:
                raw, status = resp.read(), resp.status
        except urllib.error.HTTPError as e:  # 接口的 ok:false 带 4xx 状态, 响应体仍是 JSON
            raw, status = e.read(), e.code
        except (urllib.error.URLError, OSError, ValueError) as e:  # URLError / 超时 / 连接重置 / 非法 URL
            raise Unreachable(f"{url}: {getattr(e, 'reason', None) or e}") from e
        try:
            return status, json.loads(raw.decode("utf-8"))
        except ValueError:
            return status, None

    def api(self, path, body=None):
        """控制类接口: ok:false 即失败。返回响应 JSON。"""
        status, payload = self.call(path, body)
        if not isinstance(payload, dict) or not payload.get("ok"):
            info = payload if isinstance(payload, dict) else {"message": payload if payload is not None else "非 JSON 响应"}
            raise StepError(f"{'POST' if body is not None else 'GET'} /api/{path} → HTTP {status} {info.get('code') or ''}: {info.get('message')}")
        return payload

    def state(self):
        return self.api("state")


class Demo:
    def __init__(self, args):
        self.b = Backend(args.url, os.environ.get("HOME_CARE_API_TOKEN"))
        self.args = args
        self.speed = args.speed
        self.outcome = "decline" if args.outcome == "declined" else args.outcome
        self.acts = [1, 2, 3] if args.act == "all" else [int(args.act)]
        self.poll = max(0.25, 1.0 / args.speed)  # 轮询间隔
        self.beat = 2.0 / args.speed  # 打出一条口播提示后停一下, 留念稿的时间
        self.t0 = time.monotonic()
        self.connected = False
        self.passed = []
        self.failed = []  # [(幕号或 0, 原因)]
        self.ack_timeout_s = 15  # 询问时长; 开跑时从 /api/config 读取
        self.countdown_s = 10  # 拨号倒计时; 同上

    # ---------- 输出 ----------
    def clock(self):
        s = int(time.monotonic() - self.t0)
        return f"[{s // 60:02d}:{s % 60:02d}]"

    def cue(self, picture, speech=None):
        """一步: [mm:ss] 【画面】… 【口播】…(没有口播提示时只打画面)。"""
        print(f"{self.clock()} 【画面】{picture}" + (f" 【口播】{speech}" if speech else ""), flush=True)
        if speech:
            time.sleep(self.beat)

    def note(self, text):
        print(f"{self.clock()} {text}", flush=True)

    # ---------- 等待 ----------
    def until(self, desc, check, fetch=None, progress=None):
        """轮询直到 check(快照) 返回非 None(即返回值)。
        progress(快照) 返回"进展标记"(如到点记录条数): 标记变了就重新计时; 连续 STEP_TIMEOUT_S 没有进展算超时。"""
        last = time.monotonic()
        mark = None
        while True:
            snap = (fetch or self.b.state)()
            got = check(snap)
            if got is not None:
                return got
            new_mark = progress(snap) if progress else None
            if new_mark != mark:
                mark, last = new_mark, time.monotonic()
            if time.monotonic() - last > STEP_TIMEOUT_S:
                raise StepError(f"等待超时: {desc}(连续 {STEP_TIMEOUT_S} s 没有进展)")
            time.sleep(self.poll)

    # ---------- 三幕 ----------
    def act1_patrol(self):
        self.cue("控制台 / 巡检页: 机器人在客厅 P0 起点, 准备出发", SPEECH["patrol"])
        r = self.b.api("task", {"action": "start_patrol"})
        self.note(f"开始巡检: {r.get('message')}")
        seen = 0

        def fetch():
            return self.b.api("patrol/logs")["items"], self.b.api("patrol/reports")["items"]

        def check(snap):
            nonlocal seen
            logs, reports = snap
            for row in logs[seen:]:  # 每到一个点: 停 3 秒, 读一次手环, 记一条日志
                seen += 1
                self.note(f"  到达 {row['waypoint_id']}: 手环{'在线' if row['bracelet_online'] else '离线'}, 心率 {row['hr_bpm']}, 血氧 {row['spo2_pct']}%, 记录 {row['event_code']}")
            for rep in reports:
                if rep["status"] != "done":
                    raise StepError(f"巡检报告状态是 {rep['status']}, 不是 done")
            return reports[0] if reports else None

        rep = self.until("巡检报告 done", check, fetch=fetch, progress=lambda snap: len(snap[0]))
        # 报告接口的字段是驼峰(avgArrivalErrorM / abnormalEvents); 上面的到点记录(patrol/logs)是蛇形命名
        self.cue(f"巡检完成: 到点 {rep['arrivals']}/{rep['targets']}, 用时 {rep['durationS']} s, 平均到位误差 {rep['avgArrivalErrorM']} m, 异常事件 {len(rep['abnormalEvents'])} 条")

    def act2_fetch(self):
        self.cue("老人对机器人说“帮我拿遥控器”; 机器人前往茶几(屏幕: 去茶几)")
        r = self.b.api("voice", {"text": "帮我拿遥控器"})
        if r.get("intent") != "fetch":
            raise StepError(f"“帮我拿遥控器”被解析成 {r.get('intent')}(应为 fetch): {r.get('message')}")
        self.note(f"机器人: {r.get('message')}")
        # 约 15 s: 到茶几前抓取位, 识别到物品后询问
        self.until("activeTask.phase == confirm", lambda s: s if (s["activeTask"] or {}).get("phase") == "confirm" else None)
        self.cue("老人大屏 /screen 只出现【是 / 不是】大按钮; 机器人问: 我看到一个黑色遥控器, 是您要的那件吗?", SPEECH["fetch"])
        r = self.b.api("voice", {"text": "是的"})
        self.note(f"老人: 是的 → 机器人: {r.get('message')}")
        self.until("托盘有物(state.robot.tray)", lambda s: s["robot"]["tray"])
        self.cue("递送中: 遥控器在托盘上, 机器人前往沙发旁递送位 P2(屏幕: 给您送过去)")
        self.until("机器人到达沙发旁(phase == handover)", lambda s: s if (s["activeTask"] or {}).get("phase") == "handover" else None)
        self.cue("机器人停在沙发旁, 屏幕提示请取走; 老人从托盘上取走遥控器")
        r = self.b.api("voice", {"text": "拿到了"})
        s = self.b.state()
        queued = [t["kind"] for t in [s["activeTask"], *s["queue"]] if t]
        self.cue(f"{r.get('message')}; 托盘{'已空' if s['robot']['tray'] is None else '仍有物品'}, 机器人{'回位中' if 'return_home' in queued else '待命'}")
        if r.get("intent") != "taken" or s["robot"]["tray"] is not None:
            raise StepError("“拿到了”没有完成取走")

    def act3_health(self):
        self.cue("家属端页面(手机 / 另一台电脑用本机局域网 IP 打开 /family)与控制台; 老人 A01 的手环切到心率偏快")
        r = self.b.api("sim/band", {"mode": "mild", "device_id": "A01"})
        self.note(f"模拟手环: {r.get('message')}")
        alert = self.until("alerts 出现 pending_confirm(约 6 s)",
                           lambda s: next((a for a in s["alerts"] if a["elderId"] == "A01" and a["state"] == "pending_confirm"), None))
        aid = alert["alertId"]
        self.cue(f"机器人停车、收臂并询问({', '.join(alert['items'])}); 家属端弹出琥珀色横幅“机器人正在询问老人是否需要联系家属”", SPEECH["ask"])

        def this(s):
            return next((a for a in s["alerts"] if a["alertId"] == aid), None)

        end_state = "declined" if self.outcome == "decline" else "escalated"
        if self.outcome == "need":
            self.cue("老人对机器人说“需要”", SPEECH["need"])
            self.b.api("voice", {"text": "需要"})
        elif self.outcome == "decline":
            self.cue("老人对机器人说“不需要”", SPEECH["decline"])
            self.b.api("voice", {"text": "不需要"})
        else:
            self.note(f"老人不说话, 等满 {self.ack_timeout_s} s 询问(此时不念口播, 让倒计时自己出现)")
            self.until("询问超时 → 进入拨号倒计时(helpPhase == countdown)", lambda s: s if this(s) and this(s)["helpPhase"] == "countdown" else None)
            self.cue(f"屏幕与家属端页面显示拨号倒计时剩余秒数({self.countdown_s} s); 机器人播报倒计时话术", SPEECH["silent"])
        final = self.until(f"告警变为 {end_state}", lambda s: this(s) if this(s) and this(s)["state"] == end_state else None)
        calls = self.b.state()["emergencyCalls"]
        if self.outcome == "decline":
            self.cue("机器人: 好嘞, 我不会通知任何人, 会继续留意您的读数; 然后继续刚才的任务")
            if calls:
                raise StepError("说了不需要却产生了紧急呼叫记录")
        else:
            if not calls:
                raise StepError("已升级但没有紧急呼叫记录")
            self.cue("家属端弹出红色横幅(拨打 120 / 停止呼叫 / 我已处理); 紧急呼叫记录: " +
                     "; ".join(f"trigger={c['trigger']}, status={c['status']}, 通知对象 {'+'.join(c['channels'])}" for c in calls) +
                     "(后端仿真, 只写一条记录)")
        self.note(f"告警状态: {final['state']}")
        # 收尾: 有紧急呼叫 → 家属在红色横幅上点"我已处理"(POST /api/emergency/<id>/ack {action: handled}),
        # 呼叫记录 triggered → handled, 关联告警一并处理完毕(所以不必再调 health/ack);
        # 没有呼叫("不需要"结局) → 家属"标记已处理"(POST /api/health/ack, source=caregiver)
        if calls:
            for c in calls:
                r = self.b.api(f"emergency/{c['callId']}/ack", {"action": "handled", "source": "family"})
                self.cue(f"家属点红色横幅上的“我已处理”(POST /api/emergency/{c['callId']}/ack, action=handled): {r.get('message')}", SPEECH["end"])
            calls = self.b.api("emergency")["items"]
            self.note("紧急呼叫记录: " + "; ".join(f"{c['trigger']} → {c['status']}(处理方 {c.get('resolvedBy', '?')})" for c in calls))
        else:
            r = self.b.api("health/ack", {"alert_id": aid, "source": "caregiver"})
            self.cue(f"家属按“标记已处理”(POST /api/health/ack, source=caregiver): {r.get('message')}", SPEECH["end"])
        r = self.b.api("sim/band", {"mode": "recover", "device_id": "A01"})
        self.note(f"模拟手环: {r.get('message')}")
        self.until("读数恢复 → 告警关闭", lambda s: s if not this(s) else None)
        try:
            notes = self.b.api("notifications")["items"]
            emergency_notes = [n for n in notes if n.get("level") == "emergency"]
            self.cue(f"通知记录: 紧急级 {len(emergency_notes)} 条 / 全部 {len(notes)} 条; 紧急呼叫记录 {len(self.b.api('emergency')['items'])} 条(结局 {self.outcome})")
        except StepError as e:  # 只是信息展示(带令牌时角色可能没有权限), 不算失败
            self.note(f"通知记录读取失败(不影响本幕): {e}")

    ACTS = {1: ("开场 · 定点巡检", act1_patrol), 2: ("第一幕 · 帮我拿遥控器", act2_fetch), 3: ("第三幕 · 健康异常", act3_health)}

    # ---------- 总流程 ----------
    def header(self):
        """连通性 + 环境信息(输出头几行)。连不上 → Unreachable。"""
        self.b.api("health")  # 连通性
        s = self.b.state()
        self.connected = True
        llm_mode = (self.b.call("llm")[1] or {}).get("mode", "?")
        try:
            rules = self.b.api("config")["rules"]
            self.ack_timeout_s, self.countdown_s = rules["ackTimeoutS"], rules["helpCountdownS"]
        except (StepError, KeyError, TypeError):  # 读不到就用默认值(15 / 10), 不影响演示
            pass
        clock, nav = s["clock"]["mode"], s["robot"]["navMode"]
        env = self.args.env_label or "环境未标注(--env-label 或 HOME_CARE_ENV_LABEL)"
        print("# 三幕演示自动脚本 tools/demo_autoplay.py · 实际运行输出")
        print(f"# 环境: {env} · 执行器: {nav}({'后端仿真执行器' if nav == 'sim' else '外部执行器'}) · 时钟: {clock}({'实时时钟' if clock == 'realtime' else '非实时'}) · "
              f"LLM: {llm_mode} · 服务: {self.b.base}")
        print(f"# 参数: {' '.join(sys.argv[1:]) or '(无)'} · 待演: {', '.join('第 %d 幕' % a for a in self.acts)} · 第三幕结局: {self.outcome} · "
              f"脚本速度 {self.speed:g}(只影响提示节奏, 不影响后端时钟)")
        print("# 说明: 全部是后端仿真(模拟手环 + 仿真执行器), “拨打 120”只写一条 emergency_calls 记录, 不创建真实呼叫; 开头与结尾都会 reset 回 realtime")
        self.clock_before = clock

    def run(self):
        self.note("──────── 开场准备 ────────")
        r = self.b.api("reset", {"clock": "realtime"})
        self.note(f"POST /api/reset {{\"clock\":\"realtime\"}}: {r.get('message')}(第 {r.get('run')} 轮, 时钟 {r.get('clock')})")
        if self.clock_before != "realtime":
            self.note(f"注意: 运行前时钟是 {self.clock_before}, 已随 reset 切回 realtime")
        time.sleep(self.beat)
        for n in self.acts:
            name, act = self.ACTS[n]
            self.note(f"──────── 第 {n} 幕 · {name} ────────")
            try:
                act(self)
                self.passed.append(n)
                self.note(f"✓ 第 {n} 幕通过")
            except Unreachable as e:
                self.failed.append((n, str(e)))
                self.note(f"✗ 第 {n} 幕失败(服务连不上了, 后面的幕不再演): {e}")
                break
            except Exception as e:  # 超时 / ok:false(StepError), 以及脚本自身的意外异常: 只结束这一幕, 继续下一幕
                self.failed.append((n, str(e)))
                self.note(f"✗ 第 {n} 幕失败: {type(e).__name__}: {e}")

    def finish(self):
        """收尾: reset 回 realtime + 汇总(不决定退出码, 退出码由 main 按 passed / failed 算)。"""
        self.note("──────── 收尾 ────────")
        try:
            r = self.b.api("reset", {"clock": "realtime"})
            llm_mode = (self.b.call("llm")[1] or {}).get("mode", "?")
            self.note(f"已 POST /api/reset {{\"clock\":\"realtime\"}}: {r.get('message')}(时钟 {r.get('clock')}); LLM 模式 {llm_mode}")
        except (StepError, Unreachable) as e:
            self.note(f"结尾 reset 失败: {e}")
            self.failed.append((0, f"结尾 reset 失败: {e}"))
        summary = f"通过 {len(self.passed)}/{len(self.acts)} 幕"
        if self.failed:
            summary += "; 失败: " + "; ".join(f"第 {n} 幕: {why}" if n else why for n, why in self.failed)
        self.note(f"汇总: {summary}")


def parse_args(argv=None):
    env_url = os.environ.get("HOME_CARE_URL")
    p = argparse.ArgumentParser(description="三幕演示自动脚本: 驱动真实后端(实时时钟), 按时机打出【画面】/【口播】提示。口播抄自 docs/demo_script.md。")
    p.add_argument("--act", choices=["1", "2", "3", "all"], default="all", help="演哪一幕: 1 开场·定点巡检, 2 帮我拿遥控器, 3 健康异常, all 三幕连跑(默认 all)")
    p.add_argument("--speed", type=float, choices=[1.0, 1.5, 2.0], default=1.0, help="脚本自己的等待节奏与提示(轮询间隔、念稿停顿), 不影响后端时钟(默认 1.0)")
    p.add_argument("--outcome", choices=["need", "decline", "declined", "silent"], default="need", help="第三幕结局: need 老人说需要 / decline(别名 declined) 说不需要 / silent 不说话(默认 need)")
    p.add_argument("--lang", choices=["zh"], default="zh", help="提示语言(目前只有 zh)")
    p.add_argument("--url", default=env_url or DEFAULT_URL, help=f"服务地址(默认取环境变量 HOME_CARE_URL, 否则 {DEFAULT_URL})")
    p.add_argument("--env-label", default=os.environ.get("HOME_CARE_ENV_LABEL"), help="写进输出头几行的环境标注, 如“云端沙箱”(也可用环境变量 HOME_CARE_ENV_LABEL)")
    return p.parse_args(argv)


def main(argv=None):
    demo = Demo(parse_args(argv))
    try:
        demo.header()
        demo.run()
    except Unreachable as e:
        if not demo.connected:  # 开头就没连上: 什么都没改, 直接退出
            print(f"{demo.clock()} 连不上服务: {e}\n先启动服务: bash scripts/start_all.sh(或用 HOME_CARE_URL / --url 指向别的服务)", file=sys.stderr)
            return 2
        demo.failed.append((0, f"服务中断: {e}"))
    except KeyboardInterrupt:
        demo.note("被中断(Ctrl-C)")
        demo.failed.append((0, "被中断"))
    finally:
        if demo.connected:  # 只要连上过就收尾(含被中断): reset 回 realtime
            demo.finish()
    return 0 if len(demo.passed) == len(demo.acts) and not demo.failed else 1


if __name__ == "__main__":
    sys.exit(main())
