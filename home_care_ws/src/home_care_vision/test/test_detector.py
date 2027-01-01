"""detector 的单测: Detection 校验、FakeDetector 剧本(可配置 / 可复现 / 按时间轮换)、YoloDetector 占位(延迟导入、中文报错、
用假的 ultralytics 验证结果映射)。不需要 ROS / numpy / torch / 相机。"""
import sys
import types

import pytest

from home_care_vision.detector import FAKE_PROFILES, ITEM_IDS, LABEL_TO_ITEM, _SCRIPT, Detection, Detector, FakeDetector, YoloDetector, build_detector


class FakeFrame:
    """最简的"图像": 只带 shape, 假检测器只读它。"""

    def __init__(self, height, width):
        self.shape = (height, width, 3)


class _List(list):
    """带 tolist() 的 list(假装 torch 张量)。"""

    def tolist(self):
        return [list(r) if isinstance(r, list) else r for r in self]


def test_detection_validates_itself():
    assert Detection("cup", 0.5, (1, 2, 3, 4)).depth_m is None and Detection("cup", 0.5, (1, 2, 3, 4)).yaw_deg is None
    for bad in [dict(score=1.5), dict(bbox=(0, 0, 0, 4)), dict(bbox=(0, 0, 4, 0)), dict(bbox=(-1, 0, 4, 4)), dict(bbox=(1, 2, 3)), dict(depth_m=0.0)]:
        with pytest.raises(ValueError):
            Detection("cup", bad.get("score", 0.5), bad.get("bbox", (1, 2, 3, 4)), depth_m=bad.get("depth_m"))


def test_label_tables_match_item_ids():
    """物品编号与 home_care_gazebo/config/items.json 一致(三个物品), 人体标签为 person。"""
    assert set(LABEL_TO_ITEM.values()) == set(ITEM_IDS) == {"remote", "cup", "tissue_pack"}
    assert LABEL_TO_ITEM["遥控器"] == "remote" and LABEL_TO_ITEM["手帕纸"] == "tissue_pack"
    d = Detection("person", 0.9, (0, 0, 10, 10))
    assert d.is_person() and not d.is_item() and d.item_id() is None
    assert Detection("遥控器", 0.9, (0, 0, 10, 10)).is_item() and Detection("遥控器", 0.9, (0, 0, 10, 10)).item_id() == "remote"
    assert not Detection("chair", 0.9, (0, 0, 10, 10)).is_item() and not Detection("chair", 0.9, (0, 0, 10, 10)).is_person()
    assert Detection("cup", 0.123456, (1, 2, 3, 4)).to_json() == {"label": "cup", "score": 0.1235, "bbox": [1, 2, 3, 4], "depth_m": None,
                                                                    "yaw_deg": None, "track_id": None, "facing": None, "gesture": None}


@pytest.mark.parametrize("profile", FAKE_PROFILES)
def test_fake_profiles_produce_valid_detections_inside_frame(profile):
    f = FakeDetector(profile, width=640, height=480, seed=1)
    dets = f.detect(FakeFrame(480, 640), now_s=1.0)
    assert isinstance(f, Detector) and f.name == "fake" and f.profile == profile
    assert all(0 <= d.bbox[0] and d.bbox[0] + d.bbox[2] <= 640 and 0 <= d.bbox[1] and d.bbox[1] + d.bbox[3] <= 480 for d in dets), dets
    assert all(0 < d.score <= 0.99 and (d.is_item() or d.is_person()) for d in dets)
    assert all(abs(d.score - base) <= 0.02 for d, (_, base, _) in zip(dets, _SCRIPT.get(profile, _SCRIPT["table"])))  # 分数 = 基础值 ± 0.02
    assert (len(dets) == 0) == (profile == "empty")
    if profile == "table":
        assert [d.label for d in dets] == ["遥控器", "水杯", "手帕纸"]
    if profile in ("person", "handover"):
        p = [d for d in dets if d.is_person()]
        assert len(p) == 1 and p[0].track_id == "P1" and p[0].facing == "toward" and p[0].gesture is None  # 朝向是剧本给的, 手势没有模型 → None
        assert all(d.depth_m is None and d.yaw_deg is None for d in dets)  # 普通相机: 没深度; 2D 框: 没朝向
    scripted = FakeDetector("table", scripted_yaw=True, jitter_px=0).detect(None)
    assert [d.yaw_deg for d in scripted] == [0.0, 30.0, 60.0] and scripted[0].yaw_deg is not None  # 只有 scripted_yaw=True 才给剧本朝向(演示 ITEM_POSE 契约)
    assert FakeDetector("person", scripted_yaw=True).detect(None)[0].yaw_deg is None  # 人体永远没有朝向


def test_fake_is_reproducible_with_same_seed_and_differs_across_seeds():
    def run(seed):
        f = FakeDetector("table", seed=seed)
        return [d.bbox + (d.score,) for d in f.detect(None, 0.0)] + [d.bbox for d in f.detect(None, 0.5)]
    assert run(7) == run(7) and run(7) != run(8)
    assert FakeDetector("table", seed=1, jitter_px=0).detect(None)[0].bbox == (358, 226, 205, 19)  # 无抖动时完全由剧本比例决定


def test_fake_uses_frame_shape_or_config_and_counts_frames():
    big = FakeDetector("table").detect(FakeFrame(960, 1280))[0].bbox
    small = FakeDetector("table", width=1280, height=960, jitter_px=0).detect(FakeFrame(480, 640))[0].bbox
    default = FakeDetector("table", width=1280, height=960, jitter_px=0).detect(None)[0].bbox
    assert big[2] == 205 and small[2] == 102 and default == (358, 226, 205, 19)  # 用图像的 shape, 没图像时用配置尺寸
    f = FakeDetector("empty")
    assert f.detect(None, 0.0) == [] and f.detect(None, 1.0) == [] and f.frames == 2


def test_fake_cycle_profile_follows_time_then_frame_number():
    f = FakeDetector("cycle", seed=3, cycle_s=2.0)
    assert [f.detect(None, now_s=t)[0].label for t in (0.0, 1.9, 2.0, 3.9, 4.0, 5.9, 6.0)] == ["遥控器", "遥控器", "水杯", "水杯", "手帕纸", "手帕纸", "遥控器"]
    g = FakeDetector("cycle", seed=3, cycle_s=1.0)  # 没给时间 → 按帧号(每帧 cycle_s)
    assert [g.detect()[0].label for _ in range(4)] == ["遥控器", "水杯", "手帕纸", "遥控器"]


def test_fake_noisy_profile_has_a_low_score_detection():
    """末尾是低分误检(0.22 ± 0.02): 节点默认 min_score 0.5 会把它过滤掉。"""
    scores = sorted(d.score for d in FakeDetector("noisy", seed=5).detect(None))
    assert scores[0] < 0.5 and all(s > 0.5 for s in scores[1:]) and len(scores) == 4


def test_fake_set_profile_and_validation():
    f = FakeDetector("table", seed=1, depth_m=1.3)
    assert f.detect(None)[0].depth_m == 1.3
    f.set_profile("person")
    assert f.profile == "person"
    with pytest.raises(ValueError):
        f.set_profile("nope")
    assert f.profile == "person"  # 非法剧本不改变当前剧本
    with pytest.raises(ValueError):
        FakeDetector("nope")
    for kwargs in ({"width": 0}, {"height": -1}, {"jitter_px": -1}, {"cycle_s": 0}, {"depth_m": 0}):
        with pytest.raises(ValueError):
            FakeDetector("table", **kwargs)
    assert len(set(FAKE_PROFILES)) == len(FAKE_PROFILES) and "empty" in FAKE_PROFILES and "cycle" in FAKE_PROFILES


def test_importing_detector_does_not_import_torch_or_ultralytics():
    assert "torch" not in sys.modules and "ultralytics" not in sys.modules


def test_yolo_detector_without_ultralytics_raises_chinese_module_not_found():
    """本机没有 ultralytics: 构造函数给出带中文说明的 ModuleNotFoundError(延迟导入, 不在模块顶层)。"""
    if "ultralytics" in sys.modules:
        pytest.skip("本机装了 ultralytics, 无法测未安装的分支")
    with pytest.raises(ModuleNotFoundError, match="ultralytics") as err:
        YoloDetector()
    msg = str(err.value)
    assert "pip install ultralytics" in msg and "不附带" in msg and "detector:=fake" in msg  # 说明怎么装、仓库不附带权重、怎么降级
    assert isinstance(err.value.__cause__, ModuleNotFoundError) and err.value.__cause__.name == "ultralytics"
    assert "torch" not in sys.modules and "ultralytics" not in sys.modules  # 失败后也没有把 torch / ultralytics 带进来


def test_yolo_detector_with_fake_ultralytics_maps_results(monkeypatch):
    """用假的 ultralytics 模块(不装 torch)验证: 权重延迟到首次 detect 才加载、xyxy → (x, y, w, h)、类名 → label。"""
    calls = []

    class FakeBoxes:
        def __init__(self):
            self.xyxy = _List([[10.0, 20.0, 110.0, 170.0], [200.6, 30.4, 260.9, 80.2]])
            self.conf = _List([0.91, 0.42])
            self.cls = _List([0.0, 67.0])

    class FakeModel:
        names = {0: "person", 67: "cell phone"}

        def __init__(self, weights):
            calls.append(("load", weights))

        def predict(self, frame, conf, imgsz, device, verbose):
            calls.append(("predict", conf, imgsz, device, verbose))
            return [types.SimpleNamespace(boxes=FakeBoxes())]

    fake = types.ModuleType("ultralytics")
    fake.YOLO = FakeModel
    monkeypatch.setitem(sys.modules, "ultralytics", fake)
    y = YoloDetector(weights="home_items_n.pt", conf=0.3, imgsz=320, device="cpu")
    assert y.name == "yolo" and calls == []  # 构造时不加载权重
    assert y.detect(None) == [] and calls == []  # 没有图像不推理, 也不伪造结果
    dets = y.detect(FakeFrame(480, 640), 1.0)
    assert calls == [("load", "home_items_n.pt"), ("predict", 0.3, 320, "cpu", False)]
    assert [(d.label, d.score, d.bbox) for d in dets] == [("person", 0.91, (10, 20, 100, 150)), ("cell phone", 0.42, (201, 30, 60, 50))]
    assert dets[0].is_person() and not dets[0].is_item() and dets[0].track_id is None and dets[0].facing is None  # 2D 检测器不给跟踪编号 / 朝向 / 手势
    assert dets[0].yaw_deg is None  # 没有朝向观测 → 节点不会往 /home/detect/item_pose 发
    y.close()
    assert y._model is None


def test_yolo_detector_validates_parameters(monkeypatch):
    monkeypatch.setitem(sys.modules, "ultralytics", types.ModuleType("ultralytics"))
    for kwargs in ({"conf": 0.0}, {"conf": 1.0}, {"imgsz": 0}):
        with pytest.raises(ValueError):
            YoloDetector(**kwargs)


def test_build_detector_dispatch():
    assert isinstance(build_detector("fake"), FakeDetector) and build_detector("fake", profile="empty").profile == "empty"
    with pytest.raises(ValueError, match="fake"):
        build_detector("aruco")
    if "ultralytics" not in sys.modules:
        with pytest.raises(ModuleNotFoundError):
            build_detector("yolo")
