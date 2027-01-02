# 颐护智伴（laonainai）· 居家养老协助机器人

面向居家养老的多模态生活协助与健康异常响应机器人。
**只做提醒、确认、通知，不构成医疗诊断；阈值是演示参数。**

计划、里程碑与验收标准见 **[`docs/项目计划.md`](docs/项目计划.md)**（唯一计划来源）。本仓库是 `yihu_public/home_care`（居家版）的延续版本，来源见 [`docs/CREDITS.md`](docs/CREDITS.md)。

## 现在做到哪一步

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M0 | 基线落地（本仓库 + 本机 Gazebo 验收） | ✅ 完成：vitest 92/92（M0 基线；当前 115/115），巡检 4/4，取物 3/3 |
| M1 | 可动老人（官方 actor）+ 卧床老人 + 导航可视化 | ✅ 完成：巡检 2 圈 8/8，到位误差均值 3.0 cm |
| M2 | 语音闭环（ASR / TTS / 唤醒） | 未开始 |
| M3 | LLM 对话与意图（默认关闭，可插拔） | 未开始 |
| M4 | 视觉升级（YOLO + ArUco 兜底） | 未开始 |
| M5 | 手环接入层 + **紧急联系先问老人** + 隐私 | 🔶 紧急联系流程完成（场景测试 9/9）；BLE 接入 / 隐私加密未开始 |
| M6 | 家属端 / 护理端网页 + 机器人屏幕 | 🔶 紧急联系页面完成（`/family`，浏览器实测 8/8）；其余页面未开始 |
| M7 | 三幕联调 + 实测指标 + 答辩材料 | 未开始 |

基线已具备：Next.js + PostgreSQL 确定性引擎（调度 / 健康状态机 / 服药 / 巡检 / 自带 IK）；ROS 2 Humble 侧 `home_care_bridge`（bridge / arm_server / ArUco item_detector）+ `home_care_gazebo`（7×5 m 一室一厅、P0–P3 航点、Nav2、单臂 + 托盘 + 头部相机、可动老人 actor + 卧床老人模型、`elder_pose_sim` 真值位姿）。

**开工前请先读 [`docs/doc_issues.md`](docs/doc_issues.md)**：臂座高度、遥控器摆向和到位门限的核验结论都在里面，不要按直觉改。

## 运行（本机：Ubuntu 22.04 + apt ROS 2 Humble + Gazebo Classic 11）

```bash
cp .env.example .env                       # 填好 DATABASE_URL（默认与 scripts/start_db.mjs 一致）
npm install && npm run build
source scripts/env.sh                      # 任何新终端 / 脚本先 source 这个（非交互 shell 不会读 .bashrc）
(cd home_care_ws && colcon build --symlink-install)
bash scripts/start_all.sh                  # 数据库 → 后端 → headless Gazebo → external 模式
GUI=true bash scripts/start_all.sh         # 需要看 Gazebo 画面时
bash scripts/stop_all.sh                   # 统一停止，避免残留进程占端口
```

- 精细模型生成/校验需要 `python3-numpy`、`python3-pil`（Ubuntu：`sudo apt install python3-numpy python3-pil`）；可动老人 DAE 由 `start_all.sh` 自动生成并校验绑定，详见 [视觉模型精细化](docs/visual_models.md)。
- `scripts/enter_laonainai.sh` 打开一个干净环境的交互终端。
- 没有 apt ROS 的机器仍可用 RoboStack 方式：`bash tools/setup_ros_env.sh`（约 10 GB），再 `xvfb-run -a ros2 launch home_care_gazebo home_sim.launch.py`。
- 首次启动后端自动建表。局域网访问请设置 `HOME_CARE_API_TOKEN`，请求带 `x-api-key`；设置了令牌时，`/family` 页面在右上角输入令牌登录（`POST /api/auth` → HttpOnly cookie `home_care_token`）以便 SSE 推送可用。`GET /api/health` 仍是无需鉴权的本机就绪探针。`GET /` 返回全部接口清单。

## 常用接口（POST 一律 `Content-Type: application/json`）

| 接口 | 说明 |
|---|---|
| `GET /api/state` | 总览（`?show_names=1` 才带称呼） |
| `POST /api/voice {text}` | 模拟语音 |
| `POST /api/task {action}` | start_patrol / start_fetch / return_home / cancel / reset |
| `POST /api/med/trigger {elder_id}` · `/api/med/ack {task_id, source}` | 吃药 |
| `POST /api/health/ack {alert_id, source, then}` | `voice/screen/page` = 老人确认；`caregiver/family` = 处理完毕 |
| `POST /api/health/respond {alert_id, answer, source}` | 老人对"要不要给家里人打电话 / 打 120"的回答：`need_help` / `decline_help` / `ok`（屏幕或页面按钮，与语音同等效力） |
| `GET /api/emergency` · `POST /api/emergency/:id/ack {action, source}` | 紧急呼叫记录；家属 / 护理端 `cancel`（停止呼叫）或 `handled`（已处理） |
| `GET /api/events/stream` | SSE 实时推送 alert / emergency_call / notification / say / task 事件 |
| `GET /family` | 家属端页面：紧急横幅（拨打 120 / 停止呼叫 / 我已处理）、询问倒计时、老人手环、机器人屏幕镜像、演示控制台 |
| `POST /api/sim/band {mode}` · `/api/sim/fault` | 演示与故障注入 |
| `GET /api/notifications` · `/api/alerts/:id` · `/api/summary` | 家属 / 护理端 |
| `GET /api/patrol/reports/:id?format=md` · `/api/export/*.jsonl` | 导出 |
| `GET /api/metrics` | 只按实际记录统计，无样本写"待测" |
| `POST /api/robot/estop {engaged}` | 软件急停 |

## 测试

```bash
npx vitest run                                              # 引擎 + 随机压力（不需要服务）
HOME_CARE_URL=http://127.0.0.1:3000 npx vitest run          # 加上 HTTP/数据库（会清空数据）
python3 tools/smoke_home_core.py --rounds 10                # 三幕连续批跑（会清空数据）
python3 tools/emergency_scenarios.py --out docs/evidence/emergency_scenarios.txt   # 紧急联系 7 组场景 / 9 项断言（会清空数据）
node tools/family_page_check.mjs --out docs/evidence      # 家属端页面浏览器实测（Firefox + geckodriver；会清空数据并截图）
python3 tools/check_home_geometry.py && python3 tools/arm_reachability.py
python3 tools/check_visual_assets.py                  # 精细网格/材质/绑定；有官方 DAE 时同时校验老人动画
python3 -m pytest -q home_care_ws/src/home_care_gazebo/test
python3 tools/export_layout.py --check
python3 tools/gazebo_acceptance.py --laps 1 --fetches 3 --interrupts 1   # Gazebo 真值验收（需先 start_all）
```

改布局只改 `tools/home_layout.py`，再依次运行：`arm_reachability.py` → `export_layout.py` → `build_home_robot.py` → `build_home_world.py` → `generate_home_map.py`。

## 文档

[项目计划](docs/项目计划.md) · [架构](docs/architecture.md) · [视觉模型](docs/visual_models.md) · [演示脚本](docs/demo_script.md) · [指标](docs/metrics.md) · [审查记录](docs/review_log.md) · [核验结论](docs/doc_issues.md) · [证据](docs/evidence/) · [来源](docs/CREDITS.md)
