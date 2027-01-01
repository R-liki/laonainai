"""messages 的单测: ITEM_POSE 与 bridge 同一形态(恰好 6 个字段)、人体记录匿名、物品记录、帧消息可 JSON 往返且能原样通过隐私白名单。
不需要 ROS / numpy / 相机。"""
import json
import math

import pytest

from home_care_vision import messages as ms
from home_care_vision.detector import ITEM_IDS, Detection, FakeDetector
from home_care_vision.geometry import COFFEE_TABLE_Z, estimate_position, ground_estimate

PERSON_FIELDS = {"track_id", "score", "bbox", "x", "y", "z", "bearing_deg", "range_m", "depth_m", "facing", "gesture"}
ITEM_FIELDS = {"id", "label", "score", "bbox", "x", "y", "z", "bearing_deg", "range_m", "depth_m", "yaw_deg"}


def test_item_pose_json_has_exactly_the_bridge_fields():
    """与 home_care_bridge/topics.py 的 ITEM_POSE 一致: {id, x, y, z, yaw_deg, stamp}(map 系); nav2_executor 按 id 收集并读这 6 个键。"""
    assert ms.ITEM_POSE_TOPIC == "/home/detect/item_pose" and ms.ITEM_POSE_FIELDS == ("id", "x", "y", "z", "yaw_deg", "stamp")
    msg = ms.item_pose_json("remote", (2.2, 2.735, 0.63), 118.0, 1234.5)
    assert msg == {"id": "remote", "x": 2.2, "y": 2.735, "z": 0.63, "yaw_deg": 118.0, "stamp": 1234.5} and tuple(msg) == ms.ITEM_POSE_FIELDS
    assert json.loads(json.dumps(msg)) == msg and msg["stamp"] == 1234.5  # 时间戳原样(ROS 时钟, 秒), 不四舍五入
    for bad in [("", (0, 0, 0), 0.0, 0.0), ("cup", (math.nan, 0, 0), 0.0, 0.0), ("cup", (0, 0, 0), math.inf, 0.0), ("cup", (0, 0, 0), 0.0, math.nan)]:
        with pytest.raises(ValueError):
            ms.item_pose_json(*bad)


def test_wrap_yaw():
    assert ms.wrap_yaw(190.0) == -170.0 and ms.wrap_yaw(-180.0) == 180.0 and ms.wrap_yaw(118.0 + 720.0) == 118.0 and ms.wrap_yaw(0.0) == 0.0
    assert ms.item_pose_json("cup", (0, 0, 0), 838.0, 0.0)["yaw_deg"] == 118.0


def test_person_record_is_anonymous(policy, cam):
    """人体记录只有临时编号 / 框 / 位置 / 距离 / 方位 / 朝向 / 手势: 没有姓名、没有人脸, 也不带设备编号。"""
    for d in FakeDetector("person").detect(None):
        rec = ms.person_record(d, estimate_position(d.bbox, cam, 0.0), policy)
        if d.is_person():
            assert set(rec) == PERSON_FIELDS and rec["track_id"] == "P1" and 0.5 <= rec["range_m"] <= 0.8 and rec["z"] == 0.0
            assert rec["depth_m"] is None and rec["gesture"] is None and rec["facing"] == "toward"
            assert "device_id" not in rec and "name" not in rec and "face" not in rec and "elder_name" not in rec
            assert json.dumps(rec, allow_nan=False, ensure_ascii=False)
        else:
            assert rec is None  # 不是人体 → 不进人体话题
    person = Detection("person", 0.9, (100, 100, 50, 200))
    assert ms.person_record(person, ground_estimate((0, 0, 0, 10), cam), policy) is None  # 估计无效 → None
    assert ms.person_record(Detection("cup", 0.9, (0, 0, 10, 10)), ground_estimate((0, 0, 10, 10), cam), policy) is None  # 不是人 → None
    assert ms.person_record(person, estimate_position(person.bbox, cam, 0.0)) == ms.person_record(person, estimate_position(person.bbox, cam, 0.0), policy)


def test_item_record_uses_item_ids_and_support_plane(policy, cam):
    dets = FakeDetector("table", jitter_px=0).detect(None)
    recs = [ms.item_record(d, estimate_position(d.bbox, cam, COFFEE_TABLE_Z), policy) for d in dets]
    assert [r["id"] for r in recs] == ["remote", "cup", "tissue_pack"] and set(recs[0]) == ITEM_FIELDS
    assert all(r["z"] == COFFEE_TABLE_Z and 0.8 <= r["range_m"] <= 1.0 and r["depth_m"] is None and r["yaw_deg"] is None for r in recs)
    assert recs[0]["label"] == "遥控器" and recs[0]["bbox"] == [358, 226, 205, 19]
    assert ms.item_record(dets[0], ground_estimate((0, 0, 0, 10), cam), policy) is None  # 估计无效 → None
    assert ms.item_record(Detection("person", 0.9, (0, 0, 10, 10)), ground_estimate((0, 0, 10, 10), cam), policy) is None  # 不是物品 → None
    assert set(ms.item_record(dets[0], estimate_position(dets[0].bbox, cam, COFFEE_TABLE_Z))) == ITEM_FIELDS  # 不传策略: 不清洗, 字段相同


def test_frame_json_shape_and_roundtrip_through_policy(policy, cam):
    items = [ms.item_record(d, estimate_position(d.bbox, cam, COFFEE_TABLE_Z), policy) for d in FakeDetector("table").detect(None)]
    persons = [ms.person_record(d, estimate_position(d.bbox, cam, 0.0), policy) for d in FakeDetector("handover").detect(None) if d.is_person()]
    stamp = 1042.123456789
    im, pm = ms.frame_json("items", items, stamp), ms.frame_json("persons", persons, stamp)
    assert set(im) == {"stamp", "frame", "items"} and set(pm) == {"stamp", "frame", "persons"} and im["frame"] == pm["frame"] == "base_footprint"
    assert im["items"] == items and pm["persons"] == persons and im["stamp"] == stamp
    for msg in (im, pm, ms.frame_json("persons", [], 0.0)):  # 没记录也发空数组 = 本帧没有
        assert policy.scrub_metadata(msg) == msg and policy.dropped_fields(msg) == []  # 消息原样通过隐私白名单
        assert json.loads(json.dumps(msg, allow_nan=False, ensure_ascii=False)) == msg
    assert ms.frame_json("persons", [], 0.0) == {"stamp": 0.0, "frame": "base_footprint", "persons": []}
    with pytest.raises(ValueError):
        ms.frame_json("faces", [], 0.0)


def test_injected_identity_in_a_person_message_is_scrubbed(policy, cam):
    """即便有人往人体记录里塞了姓名 / 设备编号, 发布前过一遍白名单也会被拦下。"""
    persons = [ms.person_record(d, estimate_position(d.bbox, cam, 0.0), policy) for d in FakeDetector("person").detect(None) if d.is_person()]
    persons[0].update(elder_name="张三", device_id="A01", face_embedding=[0.1, 0.2])
    msg = ms.frame_json("persons", persons, 1.0)
    clean = policy.scrub_metadata(msg)
    assert set(clean["persons"][0]) == PERSON_FIELDS and policy.dropped_fields(msg) == ["persons.elder_name", "persons.device_id", "persons.face_embedding"]
