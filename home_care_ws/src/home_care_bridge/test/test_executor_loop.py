import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from home_care_bridge.executor_loop import BridgeLoop  # noqa: E402

ACTION = {"actionId": "a1", "kind": "navigate", "goal": {"x": 1.0, "y": 2.0, "yawDeg": 0.0}}


class FakeApi:
    def __init__(self, action=ACTION, fail_post=0, post_code=None):
        self.action = action
        self.fail_post = fail_post
        self.post_code = post_code
        self.posts = []

    def get(self, path):
        return {"ok": True, "navMode": "external", "estop": False, "action": self.action}

    def post(self, path, body):
        self.posts.append(dict(body))
        if self.fail_post:
            self.fail_post -= 1
            raise OSError("timeout")
        if self.post_code:
            return {"ok": False, "code": self.post_code, "message": "rejected"}
        return {"ok": True}


class FakeExecutor:
    def __init__(self):
        self.starts = []
        self.cancels = 0
        self.result = {"success": True}

    def start(self, action):
        self.starts.append(action)

    def cancel(self):
        self.cancels += 1

    def poll(self):
        return self.result


def test_failed_post_resets_reported_id_and_redispatches():
    """POST 结果失败/超时: reported_id 不得保留, 同一 actionId 应能重新派发。"""
    api, ex = FakeApi(fail_post=1), FakeExecutor()
    loop = BridgeLoop(api, ex, backoff_base_s=0.0)
    loop.tick()
    assert ex.starts == [ACTION]
    assert loop.reported_id is None
    assert loop.current_id is None
    assert loop.post_failures == 1
    assert api.posts == [{"action_id": "a1", "success": True}]
    loop.tick()
    assert ex.starts == [ACTION, ACTION]  # 同一 actionId 重新派发
    assert loop.reported_id == "a1"
    assert loop.current_id is None
    assert loop.post_failures == 0


def test_backoff_delays_repeated_redispatch():
    api, ex = FakeApi(fail_post=10), FakeExecutor()
    loop = BridgeLoop(api, ex, backoff_base_s=0.5, backoff_max_s=2.0)
    loop.tick()
    assert ex.starts == [ACTION] and loop.reported_id is None
    now = time.monotonic()
    assert loop.retry_at > now  # 失败后退避窗口内不重发
    loop.tick()
    assert ex.starts == [ACTION]
    loop.retry_at = 0.0  # 模拟退避时间已过
    loop.tick()
    assert ex.starts == [ACTION, ACTION]
    assert loop.post_failures == 2
    assert loop.retry_at >= time.monotonic() + 0.4  # 第二次失败退避加倍(0.5 -> 1.0)


def test_successful_post_marks_reported_and_skips_same_action():
    api, ex = FakeApi(), FakeExecutor()
    loop = BridgeLoop(api, ex)
    loop.tick()
    assert loop.reported_id == "a1" and loop.current_id is None
    assert api.posts == [{"action_id": "a1", "success": True}]
    loop.tick()
    assert ex.starts == [ACTION]  # 已确认消费的 actionId 不重复派发


def test_permanent_rejection_is_consumed_without_retry():
    api, ex = FakeApi(post_code="stale"), FakeExecutor()
    loop = BridgeLoop(api, ex)
    loop.tick()
    assert loop.reported_id == "a1" and loop.current_id is None
    assert loop.post_failures == 0
    loop.tick()
    assert ex.starts == [ACTION]


class FlakyExecutor(FakeExecutor):
    def __init__(self, fail_start=0, fail_poll=0, fail_cancel=0):
        super().__init__()
        self.fail_start = fail_start
        self.fail_poll = fail_poll
        self.fail_cancel = fail_cancel

    def start(self, action):
        super().start(action)
        if self.fail_start:
            self.fail_start -= 1
            raise RuntimeError("bad action goal")

    def poll(self):
        if self.fail_poll:
            self.fail_poll -= 1
            raise RuntimeError("poll crash")
        return super().poll()

    def cancel(self):
        super().cancel()
        if self.fail_cancel:
            self.fail_cancel -= 1
            raise RuntimeError("cancel crash")


def test_executor_start_exception_does_not_crash_and_retries_after_backoff():
    api, ex = FakeApi(), FlakyExecutor(fail_start=1)
    loop = BridgeLoop(api, ex, backoff_base_s=0.5)
    loop.tick()  # start 抛异常也不向外抛
    assert ex.starts == [ACTION]
    assert loop.current_id is None and loop.reported_id is None
    assert loop.retry_at > time.monotonic()
    loop.tick()  # 退避窗口内不重发
    assert ex.starts == [ACTION]
    loop.retry_at = 0.0
    loop.tick()  # 退避结束后重新派发
    assert ex.starts == [ACTION, ACTION]
    assert loop.reported_id == "a1"


def test_executor_poll_and_cancel_exceptions_do_not_crash_loop():
    api, ex = FakeApi(), FlakyExecutor(fail_poll=1, fail_cancel=2)
    loop = BridgeLoop(api, ex, backoff_base_s=0.0)
    loop.tick()  # poll 抛异常 -> 走退避与 cancel(cancel 也抛异常) 均不外抛
    assert loop.current_id is None
    loop.retry_at = 0.0
    loop.tick()  # 后续仍能正常恢复并消费
    assert loop.reported_id == "a1"


def test_non_dict_api_response_does_not_crash_loop():
    class BadApi(FakeApi):
        def get(self, path):
            return ["unexpected"]

    ex = FlakyExecutor(fail_cancel=1)
    loop = BridgeLoop(BadApi(), ex, watchdog_s=0.0)
    loop.tick()  # watchdog 超时且 _drop 里 cancel 抛异常, 都不应导致 tick 崩溃
    assert loop.current_id is None
