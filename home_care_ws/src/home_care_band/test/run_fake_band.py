#!/usr/bin/env python3
"""用假手环对真实后端跑通手环接入链路(不需要 ROS / 蓝牙)。会清空业务数据(开头与结尾各 reset 一次)。

链路: FakeBandSource → SampleMerger → to_ingest_json() → POST /api/bracelet/ingest
      (与 band_node 发布 /home/bracelet/health、bridge_node 原样转发到同一接口等价)
   python3 run_fake_band.py http://127.0.0.1:3000
"""
from __future__ import annotations

import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_band.fake_source import FakeBandSource  # noqa: E402

DEVICE = "A01"  # 只用设备编号, 不涉及姓名
RATE = 10.0  # 上报频率(Hz); 10 Hz 让后端"连续 3 个样本"的消抖更快通过


class ApiClient:
    """与 home_care_bridge/api_client.py 相同的最小 HTTP 客户端(不跨包 import, 保持本包独立)。"""

    def __init__(self, base: str, timeout: float = 5.0):
        self.base = base.rstrip("/")
        self.timeout = timeout

    def _request(self, path: str, body: dict | None = None) -> dict:
        headers = {"content-type": "application/json"}
        token = os.environ.get("HOME_CARE_API_TOKEN")
        if token:
            headers["x-api-key"] = token
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(f"{self.base}/api/{path}", data=data, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as res:
                return json.load(res)
        except urllib.error.HTTPError as err:
            return json.load(err)

    def get(self, path: str) -> dict:
        return self._request(path)

    def post(self, path: str, body: dict) -> dict:
        return self._request(path, body)


def elder(state: dict) -> dict:
    return next(e for e in state["elders"] if e["deviceId"] == DEVICE)


def vital_alerts(state: dict) -> list:
    return [a for a in state["alerts"] if a["elderId"] == DEVICE and a["type"] == "vital_abnormal"]


def drive(api: ApiClient, pred, timeout: float = 10.0) -> dict:
    end = time.time() + timeout
    while time.time() < end:
        s = api.get("state")
        if pred(s):
            return s
        time.sleep(0.1)
    raise AssertionError(f"超时: {json.dumps(elder(api.get('state')), ensure_ascii=False)}")


def post_profile(api: ApiClient, src: FakeBandSource, profile: str, seconds: float) -> int:
    """按剧本上报 seconds 秒(与节点相同的步骤: 产生读数 → 合并 → JSON → POST), 返回上报次数。"""
    src.set_profile(profile)
    posted, end = 0, time.time() + seconds
    while time.time() < end:
        src.tick()
        res = api.post("bracelet/ingest", src.sample().to_ingest_json())
        if not res.get("ok"):
            raise AssertionError(f"bracelet/ingest 被拒: {res}")
        posted += 1
        time.sleep(1 / RATE)
    return posted


def main() -> int:
    api = ApiClient(sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:3000", timeout=10)
    api.post("reset", {})
    src = FakeBandSource(DEVICE, "normal", rate_hz=RATE, seed=1)
    lines = []
    try:
        # 1. 正常读数
        post_profile(api, src, "normal", 3)
        s = drive(api, lambda s: elder(s)["bracelet"]["source"] == "external" and elder(s)["health"]["state"] == "normal")
        b = elder(s)["bracelet"]
        assert b["online"] and b["wearing"] and 65 <= b["hr"] <= 85 and 96 <= b["spo2"] <= 98 and b["batteryPct"] == 86, b
        lines.append(f"1 正常读数: 设备 {DEVICE} 心率 {b['hr']} 血氧 {b['spo2']} 电量 {b['batteryPct']}% → 数据源 external, 监测 normal")
        # 2. 未佩戴: 在线但 wearing=false、心率/血氧 null
        post_profile(api, src, "off_wrist", 3)
        s = drive(api, lambda s: elder(s)["health"]["deviceIssue"] == "not_worn")
        assert not elder(s)["bracelet"]["wearing"]
        lines.append("2 未佩戴(wearing=false, 心率/血氧 null): 设备问题 not_worn")
        # 3. 恢复
        post_profile(api, src, "normal", 2)
        s = drive(api, lambda s: elder(s)["health"]["deviceIssue"] is None and elder(s)["health"]["state"] == "normal")
        lines.append("3 重新佩戴: 设备问题清除")
        # 4. 低电量: 节点原样上报, 阈值由后端判断
        post_profile(api, src, "low_battery", 2)
        s = drive(api, lambda s: elder(s)["bracelet"]["batteryPct"] == 6)
        notes = api.get("notifications")["items"]
        assert any(n["kind"] == "device_low_battery" and DEVICE in n["body"] for n in notes), [n["kind"] for n in notes]
        lines.append("4 低电量 6% 原样上报: 后端发出 device_low_battery 通知")
        # 5. 心率过快 → urgent 告警(连续 3 个样本且持续 ≥ 5 s) → 老人回答"不需要"
        post_profile(api, src, "urgent", 6.5)
        s = drive(api, lambda s: bool(vital_alerts(s)))
        alert = vital_alerts(s)[0]
        assert alert["severity"] == "urgent" and alert["state"] == "pending_confirm", alert
        res = api.post("health/respond", {"alert_id": alert["alertId"], "answer": "decline_help", "source": "page"})
        assert res.get("ok"), res
        lines.append(f"5 心率 {alert['hr']} 持续异常: {alert['severity']} 告警 → 回答不需要 → {res['state']}")
        # 6. 读数恢复 → 告警自动关闭
        post_profile(api, src, "normal", 2)
        s = drive(api, lambda s: not vital_alerts(s) and elder(s)["health"]["state"] == "normal")
        lines.append("6 读数恢复: 告警自动关闭(recovered)")
        # 7. 节点掉线: 停止上报 > 10 s → 后端自动按离线处理(external 手环 10 s 无数据)
        time.sleep(11)
        s = drive(api, lambda s: elder(s)["health"]["deviceIssue"] == "offline", timeout=5)
        assert not elder(s)["bracelet"]["online"]
        lines.append("7 停止上报 11 s: 后端自动按离线处理")
        # 8. 断连时节点持续发布 offline 样本: 接口不拒, 状态仍是离线
        assert post_profile(api, src, "offline", 2) > 0
        s = drive(api, lambda s: not elder(s)["bracelet"]["online"])
        assert elder(s)["health"]["deviceIssue"] == "offline"
        lines.append("8 offline 样本(link_state=offline, 心率/血氧 null)持续上报: 仍是离线, 接口不拒")
    finally:
        api.post("reset", {})
    print("\n".join(lines))
    print("PASS: 外部手环接入链路(ingest → 监测 → 设备问题 / 低电量 / 告警 / 自动离线)。注意: 假数据源, 非 ROS/蓝牙实测。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
