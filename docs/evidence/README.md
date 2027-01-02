# 证据文件索引

每个文件都是脚本的真实输出。文件名后缀说明在哪台机器上测的; **不同环境的数字不能混用**:

| 后缀 | 环境 | 能说明什么 |
|---|---|---|
| (无后缀) | RoboStack 机器(4 核 4 GB 无 GPU, Gazebo Classic 11.15) | 早期 Gazebo 真值; 例外: `llm_intent_eval*.txt` 无后缀但来自云端沙箱(2027-01-02) |
| `_vm` | 本机 Ubuntu 22.04 虚拟机(12 vCPU, 7.7 GB, 无 GPU, 软件渲染, ROS 2 Humble + Gazebo Classic 11) | M0 / M1 / M5 / M6 的 Gazebo 真值与 Firefox 页面实测 |
| `_cloud` / `_ab` | z.ai 云端 Linux 沙箱(2027-01-01; **无 ROS 2 / Gazebo / 麦克风 / 蓝牙 / GPU**; 内嵌 PostgreSQL; Chromium 无头) | 后端引擎 + HTTP + 页面 + 纯逻辑单测; **不是 Gazebo 真值, 更不是实机** |

## 云端沙箱(2027-01-01)

| 文件 | 内容 | 产出命令 |
|---|---|---|
| `build_cloud.txt` | tsc 0 报错 · eslint 0 · `next build` 成功(四个页面 + API) | `npx tsc --noEmit && npm run lint && npm run build` |
| `vitest_cloud.txt` | vitest **378/378**(9 文件: 引擎 218 / 随机压力 / 回声审计 / LLM 68 / HTTP 24 / 身份 20 / 角色 36 / SSE 连接 7) | `HOME_CARE_URL=… HOME_CARE_TEST_DATABASE_URL=… npx vitest run` |
| `identity_roles_cloud.txt` | 身份加密 20 + 角色分级与登录失败限速 36 + SSE 重连 7 = **63/63**(专用测试库) | `HOME_CARE_TEST_DATABASE_URL=… npx vitest run tests/identity.test.ts tests/roles_http.test.ts tests/live_stream.test.ts` |
| `pytest_ros_cloud.txt` | ROS 包纯逻辑单测 **342/342**(band 136 · bringup 66 · voice 63 · vision 56 · bridge 15 · gazebo 6; 不需要 ROS) | `python3 -m pytest -q home_care_ws/src/*/test` |
| `smoke_10_rounds_cloud.txt` | 三幕冒烟 **10/10**(后端仿真执行器, 用时 16 s) | `python3 tools/smoke_home_core.py --rounds 10` |
| `emergency_scenarios_cloud.txt` | 紧急联系 **14/14** 项断言(第 8 组 = 已升级告警不重复呼叫 / 再答需要留痕 / 标记已处理联动呼叫) | `python3 tools/emergency_scenarios.py --out …` |
| `fake_band_cloud.txt` | 假手环 → 真实后端 ingest 链路 8 项全过 | `python3 home_care_ws/src/home_care_band/test/run_fake_band.py` |
| `family_page_ab.txt` + `shot_ab_family_*.png` | 家属端页面 Chromium 无头 **8/8**; 横幅最大 259 ms(2027-01-02 VM 修复后复测) | `node tools/family_page_check_ab.mjs --out docs/evidence` |
| `pages_ab.txt` + `shot_ab_screen_*.png` `shot_ab_console_*.png` `shot_ab_login_*.png` | `/screen` `/login` `/console` **14/14**(含配置令牌后的登录 / 家属 403 / 管理员 200; S5 加测【还没吃】走 `elder/reply`) | `node tools/pages_check_ab.mjs --out docs/evidence --secured http://127.0.0.1:3001 --family-token … --admin-token …` |
| `demo_autoplay_cloud.txt` | 三幕自动演示(`tools/demo_autoplay.py`, 实时时钟, 结局 need) **3/3**; 另 declined / silent 各 1/1(只在终端跑过) | `python3 tools/demo_autoplay.py --act all --speed 2 --outcome need --env-label 云端沙箱` |
| `rate_limit_cloud.txt` | 登录失败限速 curl 实测: 第 20 个不同错令牌 429; 成功过的令牌不受连累; 60 s 后恢复 | 第二个服务(配令牌)上 `curl -H x-api-key: wrong-N` |
| `models_cloud.txt` + `models_preview/*.png` + `models_scene_cloud.png` | 场景精细网格(sculta 生成)检查: 部件包围盒 ⊆ 碰撞盒、三角形预算; 预览为 numpy 软光栅, **不是 Gazebo 渲染** | `python3 tools/check_models.py` |
| `llm_intent_eval_mock.txt` | 55 条改写指令 mock **55/55** —— **只证明评测管线, 不代表模型能力** | `node tools/llm_intent_eval.mjs --mock --out …` |
| `llm_intent_eval.txt` | 真实模型: **待测**(未配密钥, LLM 未开启) | `node tools/llm_intent_eval.mjs --out …` |
| `geometry_cloud.txt` | 户型几何 / 臂展可达性 / 布局导出全部通过 | `python3 tools/check_home_geometry.py && …` |
| `metrics_cloud.txt` | 运行中后端一轮采集(仿真执行器: 巡检到点 4/4, 取物送达 1/1; 到位误差为仿真注入值, 无意义) | `python3 tools/collect_metrics.py --out …` |

**云端没能测的(全部写"待测")**: 真实 LLM 模型、sherpa-onnx 识别率 / 唤醒率 / 时延、真手环 BLE、Gazebo 三幕 20 次连跑与真值到位误差、Firefox 版 `tools/family_page_check.mjs`(无 geckodriver)。
