#!/usr/bin/env python3
"""Gazebo 全链路验收: 后端 + 桥 + Nav2 + 相机识别 + 力矩控制机械臂。【用仿真真值打分】, 不用机器人自己的估计。

先启动后端与 home_sim.launch.py(bridge:=true), 再在同一 ROS 环境中运行:
    python3 tools/gazebo_acceptance.py --base http://127.0.0.1:3000 --laps 1 --fetches 5 --interrupts 1
会清空业务数据。
"""
from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

import rclpy
from gazebo_msgs.msg import EntityState, ModelStates
from gazebo_msgs.srv import SetEntityState
from nav_msgs.msg import Odometry

sys.path.insert(0, str(Path(__file__).resolve().parent))
import home_layout as L  # noqa: E402


def yaw(q):
    return math.degrees(math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.y * q.y + q.z * q.z)))


class Rig:
    def __init__(self, base):
        self.base = base
        rclpy.init()
        self.node = rclpy.create_node("acceptance")
        self.gt, self.items = None, {}
        self.node.create_subscription(Odometry, "/sim/ground_truth", lambda m: setattr(self, "gt", m), 10)
        self.node.create_subscription(ModelStates, "/sim/model_states", lambda m: self.items.update(zip(m.name, m.pose)), 10)
        self.setter = self.node.create_client(SetEntityState, "/sim/set_entity_state")

    def call(self, path, body=None):
        headers = {"content-type": "application/json"}
        token = os.environ.get("HOME_CARE_API_TOKEN")
        if token:
            headers["x-api-key"] = token
        req = urllib.request.Request(f"{self.base}/api/{path}", data=None if body is None else json.dumps(body).encode(), headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                return json.load(r)
        except urllib.error.HTTPError as err:
            with err:
                try:
                    payload = json.load(err)
                except ValueError:  # 非 JSON 错误页(例如反向代理 502)
                    return {"ok": False, "message": f"HTTP {err.code} {err.reason}"}
                return payload if isinstance(payload, dict) else {"ok": False, "message": f"HTTP {err.code} 非对象响应"}

    def spin(self, seconds):
        end = time.time() + seconds
        while time.time() < end:
            rclpy.spin_once(self.node, timeout_sec=0.02)

    def pose(self):
        self.spin(0.15)
        p = self.gt.pose.pose
        return p.position.x, p.position.y, yaw(p.orientation)

    def until(self, pred, timeout, on=None):
        end = time.time() + timeout
        while time.time() < end:
            s = self.call("state")
            if on:
                on(s)
            if pred(s):
                return s
            self.spin(0.25)
        raise TimeoutError

    def put_item(self, iid):
        it = next(i for i in L.ITEMS if i["id"] == iid)
        st = EntityState(name=iid, reference_frame="world")
        st.pose.position.x, st.pose.position.y, st.pose.position.z = it["pose"][0], it["pose"][1], it["pose"][2] + 0.002
        half = math.radians(it["yaw_deg"]) / 2
        st.pose.orientation.z, st.pose.orientation.w = math.sin(half), math.cos(half)
        fut = self.setter.call_async(SetEntityState.Request(state=st))
        deadline = time.time() + 10
        while not fut.done():
            if time.time() > deadline:
                raise TimeoutError(f"SetEntityState 服务无响应: {iid}")
            rclpy.spin_once(self.node, timeout_sec=0.05)
        if fut.exception() is not None:
            raise RuntimeError(f"SetEntityState 调用失败: {fut.exception()}")
        self.spin(0.5)

    def in_tray(self, iid):
        x, y, a = self.pose()
        p = self.items[iid].position
        r = math.radians(a)
        dx, dy = p.x - x, p.y - y
        bx, by = dx * math.cos(r) + dy * math.sin(r), -dx * math.sin(r) + dy * math.cos(r)
        t = L.ROBOT["tray"]
        ok = abs(bx - t["center"][0]) < t["size_xy"][0] / 2 and abs(by - t["center"][1]) < t["size_xy"][1] / 2 and t["height"] - 0.01 < p.z < t["height"] + 0.12
        return ok, (round(bx, 3), round(by, 3), round(p.z, 3))


def active(s, kind):
    t = s["activeTask"]
    return t["phase"] if t and t["kind"] == kind else None


def true_error(rig, wid):
    x, y, a = rig.pose()
    w = L.waypoint(wid)["pose"]
    return math.hypot(x - w[0], y - w[1]), abs((a - w[2] + 180) % 360 - 180)


def patrol(rig, laps):
    rig.call("task", {"action": "start_patrol", "laps": laps})
    seen, errors = set(), []

    def on(s):
        if active(s, "patrol") == "dwell":
            n = len(rig.call("patrol/logs")["items"])
            if n not in seen:
                seen.add(n)
                wid = L.PATROL_ROUTE[n % 4]
                e = true_error(rig, wid)
                errors.append(e[0])
                print(f"  到达 {wid}: 真值误差 {e[0] * 100:.1f} cm / {e[1]:.1f}°", flush=True)

    rig.until(lambda s: not s["activeTask"] and not s["queue"], 200 * laps, on)
    r = rig.call("patrol/reports")["items"][0]
    print(f"巡检 {laps} 圈: 到达 {r['arrivals']}/{r['targets']}, 平均每圈 {r['durationS'] / laps:.0f} s, 失败点 {r['failedPoints'] or '无'}, "
          f"真值误差 平均 {sum(errors) / len(errors) * 100:.1f} cm 最大 {max(errors) * 100:.1f} cm (机器人自估平均 {r['avgArrivalErrorM'] * 100:.1f} cm)", flush=True)


def fetch(rig, i, item, interrupt):
    it = next(x for x in L.ITEMS if x["id"] == item)
    for x in L.ITEMS:  # 上一轮的物品也要真的从托盘拿走, 不能只告诉后端
        if x["enabled"]:
            rig.put_item(x["id"])
    t0 = time.time()
    res = rig.call("voice", {"text": f"帮我拿{it['name']}"})
    if not res["ok"]:
        print("  指令被拒:", res["message"])
        return False
    note = ""
    if interrupt:
        rig.until(lambda s: active(s, "fetch") == "nav_p1" and s["robot"]["action"], 20)
        rig.spin(3)
        rig.call("sim/band", {"mode": "urgent", "device_id": "A01"})
        rig.until(lambda s: s["alerts"], 20)
        t = time.time()
        while math.hypot(rig.gt.twist.twist.linear.x, rig.gt.twist.twist.linear.y) > 0.01 or abs(rig.gt.twist.twist.angular.z) > 0.03:
            rig.spin(0.02)
            if time.time() - t > 5:
                break
        note = f", 告警后 {time.time() - t:.2f} s 停稳(真值)"
        rig.spin(2)
        rig.call("voice", {"text": "我没事"})
        rig.call("sim/band", {"mode": "recover", "device_id": "A01"})
    err = []

    def on(s):
        if active(s, "fetch") == "confirm":
            err.append(true_error(rig, "P1")[0])
            rig.call("voice", {"text": "是"})

    try:
        s = rig.until(lambda s: active(s, "fetch") == "handover" or (not active(s, "fetch") and not any(q["kind"] == "fetch" for q in s["queue"])), 260, on)
        ok, where = rig.in_tray(item)
        ok = ok and active(s, "fetch") == "handover"
    except TimeoutError:
        s, ok, where = rig.call("state"), False, "超时"
    last = rig.call("tasks")["items"]
    row = next(t for t in last if t["kind"] == "fetch")
    print(f"取物 {i}: {it['name']} {'成功' if ok else '失败'} 托盘内位置 {where}, 用时 {time.time() - t0:.0f} s, P1 真值误差 {err[-1] * 100 if err else float('nan'):.1f} cm, 重试 {row['retryCount']}{note}"
          + ("" if ok else f" | {s['lastSay']}"), flush=True)
    rig.call("fetch/taken", {})
    rig.call("task", {"action": "cancel"})
    return ok


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:3000")
    ap.add_argument("--laps", type=int, default=1)
    ap.add_argument("--fetches", type=int, default=5)
    ap.add_argument("--items", default="remote")
    ap.add_argument("--interrupts", type=int, default=0)
    args = ap.parse_args()
    rig = Rig(args.base)
    rig.spin(1)
    rig.call("reset", {})
    rig.call("robot/mode", {"mode": "external"})
    if args.laps:
        patrol(rig, args.laps)
    names = args.items.split(",")
    good = sum(fetch(rig, i + 1, names[i % len(names)], i < args.interrupts) for i in range(args.fetches))
    if args.fetches:
        print(f"取物合计 {good}/{args.fetches} 成功(以真值判定物体在托盘内)")
    print("说明: Gazebo Classic 11 仿真真值, 非实机。")


if __name__ == "__main__":
    main()
