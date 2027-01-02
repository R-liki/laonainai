"""F7: 桥接节点的后台线程(worker.py)与无 HTTP 的 BridgeLoop(feed + poster 模式)。不需要 rclpy / ROS。"""
import queue
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_bridge.executor_loop import BridgeLoop  # noqa: E402
from home_care_bridge.worker import ActionFeed, EventFeed, Poster  # noqa: E402


class FakeApi:
    """可编程的假后端: 按路径记录调用次数; 可指定抛异常或返回值。"""

    def __init__(self, get_impl=None, post_impl=None):
        self.gets, self.posts = [], []
        self.get_impl, self.post_impl = get_impl, post_impl

    def get(self, path):
        self.gets.append(path)
        if self.get_impl:
            return self.get_impl(path)
        return {"ok": True, "action": None, "navMode": "external", "estop": False}

    def post(self, path, body):
        self.posts.append((path, body))
        if self.post_impl:
            return self.post_impl(path, body)
        return {"ok": True}


class FakeExecutor:
    def __init__(self, result=None):
        self.result = result
        self.starts, self.cancels = [], 0

    def start(self, action):
        self.starts.append(action)

    def cancel(self):
        self.cancels += 1

    def poll(self):
        r, self.result = self.result, None
        return r


def wait(pred, timeout=3.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.005)
    return False


def test_poster_keeps_order_and_reports_outcome():
    api = FakeApi()
    post_impl = lambda path, body: {"ok": False, "message": "nope"} if path == "bad" else {"ok": True}  # noqa: E731
    api.post_impl = post_impl
    poster = Poster(api)
    done = []
    for i in range(5):
        poster.post("voice", {"i": i}, on_done=lambda ok, i=i: done.append((i, ok)))
    poster.post("bad", {}, on_done=lambda ok: done.append(("bad", ok)))
    poster.close()
    assert [b["i"] for p, b in api.posts if "i" in b] == [0, 1, 2, 3, 4] and [p for p, _ in api.posts] == ["voice"] * 5 + ["bad"]  # FIFO, 先入先发
    assert done == [(0, True), (1, True), (2, True), (3, True), (4, True), ("bad", False)]
    assert poster.sent == 5 and poster.failed == 0
    poster.close()  # 重复 close 无害


def test_poster_survives_backend_errors_and_counts_queue_full():
    def boom(path, body):
        raise OSError("refused")

    api = FakeApi(post_impl=boom)
    poster = Poster(api)
    got = []
    poster.post("voice", {}, on_done=got.append)
    assert wait(lambda: len(api.posts) == 1)
    assert wait(lambda: got == [False])
    assert poster.failed == 1 and poster.sent == 0
    # 队列上限: 队列满时 post 返回 False 并计数(不阻塞订阅回调) —— 用一个不启动线程的 Poster 直接测入队返回值
    small = Poster.__new__(Poster)
    small.api, small.log = api, None
    small._q = queue.Queue(maxsize=1)
    small.dropped = small.sent = small.failed = 0
    assert small.post("a", {}) is True
    assert small.post("b", {}) is False and small.dropped == 1
    poster.close()


def test_action_feed_snapshots_and_age():
    api = FakeApi(get_impl=lambda p: {"ok": True, "action": {"actionId": "X1"}})
    feed = ActionFeed(api, period=0.01)
    assert feed.latest() is None and feed.age() == float("inf")
    feed.start()
    assert wait(lambda: feed.latest() is not None)
    assert feed.latest()["action"]["actionId"] == "X1"
    assert 0 <= feed.age() < 1.0
    feed.stop()
    time.sleep(0.02)
    assert feed.age() > 0.015  # 停了就不再刷新
    bad = FakeApi(get_impl=lambda p: (_ for _ in ()).throw(OSError("down")))
    f2 = ActionFeed(bad, period=0.01)
    f2.start()
    assert wait(lambda: f2.errors >= 2)
    assert f2.latest() is None and f2.age() == float("inf")
    f2.stop()


def test_event_feed_inbox_and_cursor():
    pages = [
        {"ok": True, "items": [{"id": 1, "type": "say", "payload": {"text": "你好"}}, {"id": 2, "type": "alert", "payload": {"a": 1}}], "next": 2},
        {"ok": True, "items": [{"id": 3, "type": "say", "payload": {"text": "好"}}], "next": 3},
        {"ok": True, "items": [], "next": 3},
    ]
    api = FakeApi(get_impl=lambda p: pages[min(len(api.gets) - 1, len(pages) - 1)])
    feed = EventFeed(api, period=0.01)
    feed.start()
    assert wait(lambda: len(api.gets) >= 3 and feed.after == 3)
    feed.stop()
    got = []
    while True:
        try:
            got.append(feed.inbox.get_nowait())
        except queue.Empty:
            break
    assert got == [("say", '{"text": "你好"}'), ("alert", '{"a": 1}'), ("say", '{"text": "好"}')]  # 按序, 只转发 payload
    assert all(p.startswith("events?after=") for p in api.gets) and api.gets[0] == "events?after=0"


def test_bridge_loop_in_feed_mode_does_no_http_and_reports_async():
    """feed + poster 模式: tick 里没有任何 HTTP; 结果经 poster 异步送达并回执; 失败重发。"""
    api = FakeApi()
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": {"actionId": "A1", "kind": "navigate"}}
    feed = ActionFeed(api, period=0.01)
    feed.start()
    poster = Poster(api)
    ex = FakeExecutor(result={"success": True})
    loop = BridgeLoop(api, ex, watchdog_s=0.5, feed=feed, poster=poster)
    assert wait(lambda: feed.latest() is not None)
    loop.tick()
    assert ex.starts and ex.starts[0]["actionId"] == "A1" and loop.current_id == "A1"
    assert api.posts == [] and len(api.gets) >= 1  # 到现在为止只有 feed 线程在 GET
    loop.tick()  # poll 出结果 → 投递给 poster
    assert wait(lambda: any(p == "robot/action-result" for p, _ in api.posts))
    assert loop.pending_result is not None and loop.current_id == "A1"  # 回执到之前状态不变
    loop.tick()  # 收回执
    assert loop.current_id is None and loop.pending_result is None and loop.reported_id == "A1"
    # tick 从不直接调用 api(用计数器区分不了线程, 用 thread-local 钩子)
    marks = []
    orig_get, orig_post = api.get, api.post

    def tagged(fn):
        def wrapper(*a):
            marks.append((fn.__name__, threading.current_thread().name))
            return fn(*a)
        return wrapper
    api.get, api.post = tagged(orig_get), tagged(orig_post)
    loop.tick()
    time.sleep(0.02)
    api.get, api.post = orig_get, orig_post
    assert all(name != threading.current_thread().name for _, name in marks), marks  # 没有任何调用发生在 tick 所在的线程
    feed.stop()
    poster.close()


def test_bridge_loop_watchdog_drops_action_when_feed_stale():
    api = FakeApi()
    feed = ActionFeed(api, period=0.01)
    feed.start()
    poster = Poster(api)
    ex = FakeExecutor()
    loop = BridgeLoop(api, ex, watchdog_s=0.3, feed=feed, poster=poster)
    assert wait(lambda: feed.latest() is not None)
    loop.tick()
    feed.stop()  # 不再刷新 → age 增长
    time.sleep(0.35)
    # feed 里仍是 external + 无动作; 人为塞一个进行中的动作看它被取消
    feed._data = {"ok": True, "navMode": "external", "action": {"actionId": "A2"}}
    loop.reported_id = None
    loop.current_id = "A2"  # 模拟已经开始了动作
    loop.tick()
    assert ex.cancels == 1 and loop.current_id is None
    poster.close()


def test_bridge_loop_reposts_result_until_backend_confirms():
    api = FakeApi()
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": {"actionId": "A3"}}
    state = {"fail": True}

    def post_impl(path, body):
        if state["fail"]:
            raise OSError("down")
        return {"ok": True}

    api.post_impl = post_impl
    feed = ActionFeed(api, period=0.01)
    feed.start()
    poster = Poster(api)
    ex = FakeExecutor(result={"success": False, "message": "x"})
    loop = BridgeLoop(api, ex, watchdog_s=1.0, feed=feed, poster=poster)
    assert wait(lambda: feed.latest() is not None)
    loop.tick()  # start
    loop.tick()  # poll → 投递
    assert wait(lambda: len(api.posts) >= 1)
    loop.tick()  # 收到失败回执: pending 保留
    assert loop.pending_result is not None and loop.current_id == "A3"
    state["fail"] = False
    loop.tick()  # 重发
    assert wait(lambda: any(p == "robot/action-result" for p, _ in api.posts[1:]))
    loop.tick()
    assert loop.pending_result is None and loop.reported_id == "A3"
    feed.stop()
    poster.close()


def test_bridge_loop_api_mode_still_synchronous():
    """api 模式(假执行器脚本 / 单测): 行为与以前一致。"""
    api = FakeApi()
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": {"actionId": "B1"}}
    ex = FakeExecutor(result={"success": True})
    loop = BridgeLoop(api, ex)
    loop.tick()
    loop.tick()
    assert [p for p, _ in api.posts] == ["robot/action-result"] and loop.reported_id == "B1"
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": None}
    loop.tick()
    assert loop.current_id is None


def test_bridge_loop_ack_only_clears_the_result_that_was_posted():
    """R5 复现: A1 的 action-result 还在 Poster 线程里(未回执)时后端切到 A2, 且 A2 的结果已 poll 出来。
    A1 的回执(True)到达后不能被记到 A2 头上 —— 否则 A2 的结果永远不发, 后端等不到结果只能超时(外部执行器超时)。"""
    api = FakeApi()
    shown = {"id": "A1"}
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": {"actionId": shown["id"]}}
    gate = threading.Event()

    def post_impl(path, body):
        if body["action_id"] == "A1":
            gate.wait(3.0)  # A1 的 POST 卡住, 直到测试放行
        return {"ok": True}

    api.post_impl = post_impl
    feed = ActionFeed(api, period=0.01)
    feed.start()
    poster = Poster(api)
    ex = FakeExecutor(result={"success": True})
    loop = BridgeLoop(api, ex, watchdog_s=5.0, feed=feed, poster=poster)
    try:
        assert wait(lambda: feed.latest() is not None)
        loop.tick()  # start A1
        loop.tick()  # poll → P1 投递给 poster(回执未到)
        assert wait(lambda: any(p == "robot/action-result" for p, _ in api.posts))
        assert loop.in_flight and loop.pending_result["action_id"] == "A1"
        shown["id"] = "A2"
        assert wait(lambda: feed.latest()["action"]["actionId"] == "A2")
        ex.result = {"success": True}
        loop.tick()  # 丢弃 A1(含未回执的结果), 开始 A2, 立刻 poll 出 A2 的结果: 还不能投递(等 A1 的回执)
        assert loop.current_id == "A2" and loop.pending_result["action_id"] == "A2"
        gate.set()
        time.sleep(0.05)  # 等 poster 线程把 A1 的回执放进 acks
        loop.tick()  # 收到 A1 的回执: 只结束 in_flight, A2 的结果必须仍待发
        assert loop.reported_id != "A2" and loop.current_id == "A2" and loop.pending_result["action_id"] == "A2"
        assert wait(lambda: any(p == "robot/action-result" and b["action_id"] == "A2" for p, b in api.posts))
        loop.tick()
        assert loop.reported_id == "A2" and loop.pending_result is None
    finally:
        gate.set()
        feed.stop()
        poster.close()


def test_bridge_loop_survives_full_poster_queue():
    """R5 复现: Poster 队列满时 post() 返回 False 且不会有回执; 不能把 in_flight 置为 True, 否则结果永远不再重发。"""
    api = FakeApi()
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": {"actionId": "B1"}}
    feed = ActionFeed(api, period=0.01)
    feed.start()
    small = Poster.__new__(Poster)  # 没有消费线程的 poster, 队列容量 1 且已占满
    small.api, small.log = api, None
    small._q = queue.Queue(maxsize=1)
    small.dropped = small.sent = small.failed = 0
    small._q.put(("other", {}, None))
    ex = FakeExecutor(result={"success": True})
    loop = BridgeLoop(api, ex, watchdog_s=5.0, feed=feed, poster=small)
    try:
        assert wait(lambda: feed.latest() is not None)
        loop.tick()
        loop.tick()  # poll 出结果 → 投递被拒(队列满)
        assert loop.pending_result == {"action_id": "B1", "success": True}
        assert loop.in_flight is False  # 没投出去: 不能等一个永远不会来的回执
        small._q.get_nowait()  # 腾出位置
        loop.tick()  # 下个周期重试: 这次投出去了
        assert loop.in_flight is True and small._q.qsize() == 1
        assert small._q.get_nowait()[1] == {"action_id": "B1", "success": True}
        loop.tick()  # 没有回执: 维持现状, 不重复投递
        assert small._q.qsize() == 0 and loop.pending_result is not None
    finally:
        feed.stop()


def test_event_feed_full_inbox_drops_but_cursor_advances():
    """收件箱满: 放不下的事件丢弃并计数, 游标照常推进(不会反复重拉同一段)。"""
    pages = [
        {"ok": True, "items": [{"id": 1, "type": "say", "payload": {"i": 1}}, {"id": 2, "type": "say", "payload": {"i": 2}}, {"id": 3, "type": "say", "payload": {"i": 3}}], "next": 3},
        {"ok": True, "items": [], "next": 3},
    ]
    api = FakeApi(get_impl=lambda p: pages[min(len(api.gets) - 1, 1)])
    feed = EventFeed(api, period=0.01, inbox_maxsize=1)
    feed.start()
    try:
        assert wait(lambda: feed.after == 3 and len(api.gets) >= 2)
        assert feed.dropped == 2 and feed.errors == 0
        assert [p for p in api.gets[1:]] == ["events?after=3"] * (len(api.gets) - 1)
        assert feed.inbox.get_nowait() == ("say", '{"i": 1}')
        with pytest.raises(queue.Empty):
            feed.inbox.get_nowait()
    finally:
        feed.stop()


def test_api_mode_resends_stored_result_after_post_failure():
    """api 模式: POST 失败后下个周期重发的是同一份已 poll 出的结果(执行器重新 poll 可能已拿不到), 动作 id 不变。"""
    api = FakeApi()
    api.get_impl = lambda p: {"ok": True, "navMode": "external", "action": {"actionId": "C1"}}
    state = {"fail": True}

    def post_impl(path, body):
        if state["fail"]:
            raise OSError("down")
        return {"ok": True}

    api.post_impl = post_impl
    ex = FakeExecutor(result={"success": True, "pose": [1, 2, 3]})
    loop = BridgeLoop(api, ex, watchdog_s=5.0)
    loop.tick()
    loop.tick()  # poll → POST 失败(pending 留下)
    loop.tick()  # 下个周期重发: 仍失败
    assert loop.reported_id is None and loop.current_id == "C1" and loop.pending_result == {"action_id": "C1", "success": True, "pose": [1, 2, 3]}
    assert ex.result is None  # 执行器里已经没有结果了: 重发只能靠存下来的 pending_result
    state["fail"] = False
    loop.tick()
    assert loop.reported_id == "C1" and loop.current_id is None and loop.pending_result is None
    assert [b for p, b in api.posts] == [{"action_id": "C1", "success": True, "pose": [1, 2, 3]}] * 4  # 3 次失败 + 1 次成功, 内容逐字节相同


def test_poster_survives_raising_callback_and_close_does_not_block_on_full_queue():
    """Poster 线程不能被回调异常杀死(它一死, BridgeLoop 的 in_flight 永远等不到回执); close() 在队列满时不阻塞。"""
    api = FakeApi()
    poster = Poster(api)
    done = []

    def bad_done(ok):
        raise RuntimeError("callback bug")

    poster.post("voice", {}, on_done=bad_done)
    poster.post("voice", {"i": 1}, on_done=lambda ok: done.append(ok))
    assert wait(lambda: done == [True])
    assert poster.sent == 2
    # 队列满: 后端一直不通时最可能发生在关机那一刻。close() 不能卡在 put(_STOP) 上
    stuck = threading.Event()

    def slow(path, body):
        stuck.wait(2.0)
        return {"ok": True}

    api.post_impl = slow
    full = Poster(api)
    for _ in range(500):
        assert full.post("voice", {})  # maxsize=500 刚好放满
    assert full.post("voice", {}) is False
    t0 = time.monotonic()
    full.close(timeout=0.2)
    stuck.set()
    assert time.monotonic() - t0 < 1.0  # 不等待队列腾位置
    poster.close()
