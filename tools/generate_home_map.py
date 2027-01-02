"""由唯一真源生成 Nav2 真值地图 home.pgm + home.yaml (0.025 m/px)。"""
from __future__ import annotations

from pathlib import Path

import home_layout as L

RES = 0.025  # 5 cm 栅格时 AMCL 到位真值误差约 4–6 cm
MARGIN = 0.2
OUT = Path(__file__).resolve().parents[1] / "home_care_ws/src/home_care_gazebo/maps"


def main() -> None:
    w, d = L.ROOM["width"] + 2 * MARGIN, L.ROOM["depth"] + 2 * MARGIN
    nx, ny = round(w / RES), round(d / RES)
    boxes = L.obstacle_boxes()
    rows = []
    for j in range(ny - 1, -1, -1):  # PGM 第一行是地图最北端
        y = -MARGIN + (j + 0.5) * RES
        row = bytearray()
        for i in range(nx):
            x = -MARGIN + (i + 0.5) * RES
            # 只画外轮廓, 内部为未知(与真实 SLAM 地图一致)。实心障碍会让 AMCL 认为"扫描点落进家具里"
            # 没有代价, 靠近茶几时定位被吸过去 6 cm(Gazebo 真值实测)。
            inside = [min(x - b[0], b[1] - x, y - b[2], b[3] - y) for b in boxes]
            depth = max(inside)
            row.append(254 if depth < 0 else 0 if depth < RES else 205)
        rows.append(bytes(row))
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "home.pgm").write_bytes(f"P5\n{nx} {ny}\n255\n".encode() + b"".join(rows))
    (OUT / "home.yaml").write_text(
        f"image: home.pgm\nmode: trinary\nresolution: {RES}\norigin: [{-MARGIN}, {-MARGIN}, 0.0]\n"
        "negate: 0\noccupied_thresh: 0.65\nfree_thresh: 0.25\n", encoding="utf-8", newline="\n")
    print(f"map {nx}x{ny} -> {OUT}")


if __name__ == "__main__":
    main()
