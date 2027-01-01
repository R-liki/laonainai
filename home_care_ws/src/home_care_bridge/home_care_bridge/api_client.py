"""后端 HTTP 客户端(仅标准库)。令牌从环境变量 HOME_CARE_API_TOKEN 读取。"""
from __future__ import annotations

import json
import os
import urllib.error
import urllib.request


class ApiClient:
    def __init__(self, base: str = "http://127.0.0.1:3000", timeout: float = 2.0):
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
