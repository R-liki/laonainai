"""privacy 的单测: allow_save 恒 False、内存帧数上限、白名单清洗(身份 / 人脸 / 图像 / 路径 / base64 一律丢弃)、匿名人体记录、
审计事件只含编号与统计, 以及源码级检查: 包里没有写图像的代码。不需要 ROS / numpy / 相机。"""
import ast
import copy
import json
from pathlib import Path

import pytest

from home_care_vision import privacy as pv
from home_care_vision.privacy import FORBIDDEN_KEY_SAMPLES, MAX_FRAMES_IN_MEMORY_DEFAULT, MAX_FRAMES_IN_MEMORY_LIMIT, ImagePolicy

PKG = Path(__file__).resolve().parents[1] / "home_care_vision"  # Python 包目录(节点 + 纯逻辑模块)
FORBIDDEN_IMPORTS = {"base64", "cv2", "PIL", "imageio", "shutil", "pathlib", "os", "tempfile", "pickle"}  # 编码图像 / 图像库 / 文件 IO
FORBIDDEN_CALLS = {"imwrite", "imread", "imencode", "imdecode", "imsave", "VideoWriter", "save", "tofile", "open", "write_bytes", "write_text",
                   "copy", "copyfile", "move", "dump", "dumps"} - {"dumps"}  # dumps(json)是发布 JSON 用的, 允许


def _imports_and_called_names(src: str) -> set[str]:
    """只看代码, 不看注释 / 文档字符串: AST 里的 import 名与被调用的函数名(裸名或属性名)。"""
    names: set[str] = set()
    for node in ast.walk(ast.parse(src)):
        if isinstance(node, ast.Import):
            names.update(alias.name.split(".")[0] for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            names.add((node.module or "").split(".")[0])
        elif isinstance(node, ast.Call):
            func = node.func
            if isinstance(func, ast.Name):
                names.add(func.id)
            elif isinstance(func, ast.Attribute):
                names.add(func.attr)
    return names


def test_allow_save_is_always_false_and_there_is_no_switch(policy):
    """图像不落盘是硬约束: allow_save() 恒为 False, 策略对象上唯一的属性是内存帧数上限, 没有可以打开保存的开关。"""
    assert policy.allow_save() is False
    assert all(ImagePolicy(m).allow_save() is False for m in (1, 2, MAX_FRAMES_IN_MEMORY_LIMIT))
    assert vars(policy) == {"max_frames_in_memory": MAX_FRAMES_IN_MEMORY_DEFAULT} and isinstance(policy, pv.ImagePolicy)


def test_max_frames_in_memory_is_bounded():
    assert MAX_FRAMES_IN_MEMORY_DEFAULT == 2 and MAX_FRAMES_IN_MEMORY_LIMIT == 4  # 当前帧 + 上一帧(两帧一致判定用), 不缓存历史帧
    for bad in (0, -1, MAX_FRAMES_IN_MEMORY_LIMIT + 1, 2.0, True, "2", None):
        with pytest.raises(ValueError):
            ImagePolicy(bad)
    assert ImagePolicy(4).max_frames_in_memory == 4


def test_scrub_keeps_ids_and_positions_verbatim(policy):
    rec = {"device_id": "A01", "id": "remote", "label": "遥控器", "track_id": "P1", "bbox": [10, 20, 30, 40], "x": 1.2, "y": -0.3, "z": 0.62,
           "bearing_deg": 12.5, "range_m": 0.9, "stamp": 100.5, "score": 0.9, "facing": "toward",
           "depth_m": None, "yaw_deg": None, "gesture": None, "frame": "base_footprint", "reason": "射线不朝下"}
    assert policy.scrub_metadata(rec) == rec and policy.dropped_fields(rec) == []  # 观测不到的可选字段保持 None: 不丢弃, 也不编造


def test_scrub_drops_identity_payload_and_unknown_keys(policy):
    rec = {"id": "remote", "x": 1.0, **{k: "张三" for k in FORBIDDEN_KEY_SAMPLES}, "image": b"\xff\xd8\xff\xe0", "jpeg_b64": "/9j/4AAQSkZJRg",
           "png_b64": "iVBORw0KGgo", "data_uri": "data:image/png;base64,AAAA", "long_text": "x" * 100, "path_like": "/home/z/x.jpg",
           "url": "http://x/y", "nested": {"a": 1}, "a_list": [1, 2], "nan": float("nan"), "a_bool": True, "a_str": "12"}
    assert policy.scrub_metadata(rec) == {"id": "remote", "x": 1.0}
    assert set(policy.dropped_fields(rec)) == set(rec) - {"id", "x"}


def test_scrub_rejects_bad_values_inside_whitelisted_keys(policy):
    """白名单键的值也要过检查: 编号不许像路径 / URL / base64, 数字键不许是字符串 / 布尔 / 非有限数, bbox 必须是 4 个数。"""
    rec = {"id": "a/b.jpg", "label": "x" * 40, "x": "12", "bbox": [1, 2, 3], "device_id": "A01", "score": True, "y": float("inf"),
           "track_id": "P1", "bearing_deg": 3, "track_id2": "ok"}
    assert policy.scrub_metadata(rec) == {"device_id": "A01", "track_id": "P1", "bearing_deg": 3}
    assert sorted(policy.dropped_fields(rec)) == ["bbox", "id", "label", "score", "track_id2", "x", "y"]


def test_scrub_anonymous_person_record_loses_device_and_item_ids(policy):
    """人体记录匿名: 不带设备编号 / 物品编号 / 姓名, 只留临时编号与位置 —— 不把画面里的人绑到任何编号上。"""
    rec = {"track_id": "P1", "label": "person", "x": 0.5, "bbox": [1, 2, 3, 4], "device_id": "A01", "id": "remote", "name": "张三"}
    assert policy.scrub_metadata(rec, anonymous=True) == {"track_id": "P1", "label": "person", "x": 0.5, "bbox": [1, 2, 3, 4]}
    assert sorted(policy.dropped_fields(rec, anonymous=True)) == ["device_id", "id", "name"]
    assert "device_id" in policy.scrub_metadata(rec)  # 非匿名(物品 / 审计)记录允许设备编号: 业务数据只存编号


def test_scrub_nested_person_records_are_anonymous_and_bad_lists_are_dropped(policy):
    msg = {"stamp": 1.0, "frame": "base_footprint", "persons": [{"track_id": "P1", "device_id": "A01", "bbox": [0, 0, 1, 1]}, {"name": "李四"}],
           "items": [{"id": "cup"}, "not_a_record"]}
    clean = policy.scrub_metadata(msg)
    assert clean == {"stamp": 1.0, "frame": "base_footprint", "persons": [{"track_id": "P1", "bbox": [0, 0, 1, 1]}, {}]}
    assert "items" not in clean  # 列表里混进非记录元素: 整个键丢弃(fail closed)
    assert policy.dropped_fields(msg) == ["persons.device_id", "persons.name", "items"]
    counts = {"kind": "vision.frame", "items": 2, "persons": 1}  # 同名键是计数(审计事件)时按数字放行
    assert policy.scrub_metadata(counts) == counts and policy.dropped_fields({"items": "2"}) == ["items"]


def test_scrub_does_not_mutate_input_and_copied_output_is_independent(policy):
    rec = {"id": "cup", "bbox": [1, 2, 3, 4], "name": "张三", "persons": [{"track_id": "P1", "face": 1}]}
    before = copy.deepcopy(rec)
    out = policy.scrub_metadata(rec)
    assert rec == before and out["bbox"] is not rec["bbox"] and out["persons"][0] == {"track_id": "P1"}
    for bad in (["not", "a", "dict"], "x", 3, None):
        with pytest.raises(TypeError):
            policy.scrub_metadata(bad)  # type: ignore[arg-type]
        with pytest.raises(TypeError):
            policy.dropped_fields(bad)  # type: ignore[arg-type]


def test_audit_event_has_only_ids_and_counts(policy):
    ev = policy.audit_event("vision.frame", "A01", frames=10, items=2, persons=1)
    assert ev == {"kind": "vision.frame", "device_id": "A01", "frames": 10, "items": 2, "persons": 1, "others": 0, "invalid": 0, "images_saved": 0}
    assert policy.scrub_metadata(ev) == ev and policy.dropped_fields(ev) == []  # 审计事件本身能原样通过白名单
    assert not any(k in ev for k in ("name", "face", "photo", "bbox", "embedding", "label", "track_id"))
    assert json.dumps(ev, ensure_ascii=False) == '{"kind": "vision.frame", "device_id": "A01", "frames": 10, "items": 2, "persons": 1, "others": 0, "invalid": 0, "images_saved": 0}'
    for bad in ("A02", "A03", "", "a01", "A01 "):
        with pytest.raises(ValueError):
            policy.audit_event("vision.frame", bad)
    for bad in (dict(frames=-1), dict(items=1.5), dict(persons=True), dict(others="1"), dict(invalid=-0.5)):
        with pytest.raises(ValueError):
            policy.audit_event("vision.frame", "A01", **bad)
    for bad in ("", "a b", "x" * 40, "a/b", "http://x"):
        with pytest.raises(ValueError):
            policy.audit_event(bad, "A01")
    assert policy.audit_event("vision.frame", "A01") == {"kind": "vision.frame", "device_id": "A01", "frames": 0, "items": 0, "persons": 0,
                                                         "others": 0, "invalid": 0, "images_saved": 0}


def test_no_image_writing_code_anywhere_in_the_package():
    """源码级检查("图像不落盘"写进代码): 包里没有任何写图像 / 编码图像 / base64 / 开文件 / 复制文件的调用, 也不依赖 cv2。"""
    files = sorted(PKG.glob("*.py"))
    assert len(files) >= 6
    for f in files:
        names = _imports_and_called_names(f.read_text(encoding="utf-8"))
        assert not names & FORBIDDEN_IMPORTS, f"{f.name} import 了 {names & FORBIDDEN_IMPORTS}"
        assert not names & FORBIDDEN_CALLS, f"{f.name} 调用了 {names & FORBIDDEN_CALLS}"
