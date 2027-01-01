"""FakeBandSource: 按剧本产生读数的模拟手环(演示 / 测试 / 无蓝牙时跑通链路), 不需要蓝牙, 不需要 ROS。

剧本名与后端 sim/band 的模式一致(normal / mild / urgent / brady / low_spo2 / critical_spo2 / offline /
off_wrist / low_battery), 所以页面上的"手环模式"按钮(经话题 /home/sim/band_command)可以直接切换本数据源的剧本。
数值在基础值上加小幅随机抖动; 抖动幅度保证读数仍落在同一严重度档内(演示阈值见后端 config.ts)。
"""
from __future__ import annotations

import random
from typing import Callable

from .band_source import BandSource, SampleMerger

# 剧本 → 基础读数: 心率 bpm / 血氧 % / 电量 % / 是否佩戴 / 是否在线(None = 该字段无数值)
PROFILES = {
    "normal": {"hr": 74, "spo2": 97, "battery": 86, "wearing": True, "online": True},
    "mild": {"hr": 118, "spo2": 95, "battery": 86, "wearing": True, "online": True},          # 心率偏快(mild)
    "urgent": {"hr": 138, "spo2": 94, "battery": 86, "wearing": True, "online": True},         # 心率过快(urgent)
    "brady": {"hr": 45, "spo2": 96, "battery": 86, "wearing": True, "online": True},          # 心率偏慢(mild)
    "low_spo2": {"hr": 88, "spo2": 91.5, "battery": 86, "wearing": True, "online": True},     # 血氧偏低(mild)
    "critical_spo2": {"hr": 96, "spo2": 87, "battery": 86, "wearing": True, "online": True},  # 血氧过低(urgent)
    "offline": {"hr": None, "spo2": None, "battery": 86, "wearing": True, "online": False},    # 手环离线
    "off_wrist": {"hr": None, "spo2": None, "battery": 86, "wearing": False, "online": True},  # 未佩戴: 在线但无读数
    "low_battery": {"hr": 76, "spo2": 97, "battery": 6, "wearing": True, "online": True},      # 低电量(阈值由后端判断)
}
HR_JITTER = 3  # 心率 ±3 bpm
SPO2_JITTER = 0.5  # 血氧 ±0.5%(上限 99)


class FakeBandSource(BandSource):
    def __init__(self, device_id: str, profile: str = "normal", rate_hz: float = 1.0, seed: int | None = None,
                 stale_s: float = 10.0, on_field: Callable[[str, object, float], None] | None = None, log: Callable[[str], None] | None = None):
        if rate_hz <= 0:
            raise ValueError("rate_hz 必须为正数")
        super().__init__(SampleMerger(device_id, stale_s), on_field=on_field, log=log)
        self.rng = random.Random(seed)
        self.rate_hz = rate_hz
        self.count = 0  # 已产生的读数个数
        self._profile = ""
        self.set_profile(profile)

    @property
    def profile(self) -> str:
        return self._profile

    def set_profile(self, name: str) -> None:
        """切换剧本; 未知剧本抛 ValueError, 不改变当前剧本。"""
        if name not in PROFILES:
            raise ValueError(f"未知剧本 {name!r}, 可选: {' '.join(PROFILES)}")
        self._profile = name

    def reading(self) -> dict:
        """产生一次读数 {hr, spo2, battery, wearing, online}(带小幅随机抖动)。"""
        p = PROFILES[self.profile]
        return {
            "hr": None if p["hr"] is None else p["hr"] + self.rng.randint(-HR_JITTER, HR_JITTER),
            "spo2": None if p["spo2"] is None else round(min(99.0, p["spo2"] + self.rng.choice((-SPO2_JITTER, 0.0, SPO2_JITTER))), 1),
            "battery": p["battery"], "wearing": p["wearing"], "online": p["online"],
        }

    def tick(self, now: float | None = None) -> dict:
        """产生一次读数并写入 merger(在线状态随剧本; 四个字段共用一个时间戳), 返回该读数。
        供 run() 循环调用; 没有事件循环的脚本(如 test/run_fake_band.py)也可以直接调。"""
        r = self.reading()
        self.merger.link(r["online"], now)
        for field in ("hr", "spo2", "battery", "wearing"):
            self.on_field(field, r[field], now)
        self.count += 1
        return r

    async def connect(self) -> None:
        self.merger.link(PROFILES[self.profile]["online"])

    async def disconnect(self) -> None:
        self.merger.link(False)

    async def run(self) -> None:
        """按 rate_hz 循环产生读数, 直到 stop()。"""
        self._begin()
        while True:
            self.tick()
            if await self._sleep(1.0 / self.rate_hz):
                break
        self.merger.link(False)
