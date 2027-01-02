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
