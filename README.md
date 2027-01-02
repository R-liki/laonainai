# 颐护智伴（laonainai）· 居家养老协助机器人

面向居家养老的多模态生活协助与健康异常响应机器人。
**只做提醒、确认、通知，不构成医疗诊断；阈值是演示参数。**

计划、里程碑与验收标准见 **[`docs/项目计划.md`](docs/项目计划.md)**（唯一计划来源）。本仓库是 `yihu_public/home_care`（居家版）的延续版本，来源见 [`docs/CREDITS.md`](docs/CREDITS.md)。

## 现在做到哪一步

| 里程碑 | 内容 | 状态 |
|---|---|---|
| M0 | 基线落地（本仓库 + 本机 Gazebo 验收） | ✅ 完成：vitest 92/92，巡检 4/4，取物 3/3 |
| M1 | 可动老人（官方 actor）+ 卧床老人 + 导航可视化 | ✅ 完成：巡检 2 圈 8/8，到位误差均值 3.0 cm |
| M2 | 语音闭环（ASR / TTS / 唤醒） | 🔶 接口与假后端完成（`home_care_voice`，单测 63 项，WAV / 文本注入可驱动三幕）；sherpa-onnx 真模型、真麦克风**未运行（云端无 ROS）→ 识别率 / 唤醒率 / 时延待测** |
| M3 | LLM 对话与意图（默认关闭，可插拔） | ✅ 完成单测与 mock 集成：调和规则、护栏、播报安全、抓取策略（单测 68 + HTTP 14）；mock 评测 55/55 只证明管线，**真实模型待测（未配密钥）** |
| M4 | 视觉升级（YOLO + ArUco 兜底） | 🔶 骨架（接口 / 假检测器 / 几何 / 隐私策略 + `tools/set_camera_resolution.py`）；**未装 torch / ultralytics、无权重 → 检测准确率待测**（抓取仍走 ArUco + 固定位置预设） |
| M5 | 手环接入层 + **紧急联系先问老人** + 隐私 | ✅ 紧急联系 14/14（云端）；`home_care_band`（标准 GATT + 假数据源，单测 136 项，**真手环未测**）；身份映射 AES-256-GCM 加密 + 家属 / 护理 / 管理员分级 + 登录失败限速（身份 / 角色 / SSE 重连共 63 项） |
| M6 | 家属端 / 护理端网页 + 机器人屏幕 | ✅ `/family`、`/screen`（老人大屏）、`/login`、`/console`（6 页签）；Chromium 无头实测 8/8 与 14/14（含强制模式登录）；Firefox 版 `family_page_check.mjs` 在云端**未运行** |
| M7 | 三幕联调 + 实测指标 + 答辩材料 | 🔶 指标采集脚本、答辩提纲、证据文件已就位；Gazebo 三幕 20 次连跑与真实语音时延**待测（云端无 Gazebo）** |

基线已具备：Next.js + PostgreSQL 确定性引擎（调度 / 健康状态机 / 服药 / 巡检 / 自带 IK）；ROS 2 Humble 侧 `home_care_bridge`（bridge / arm_server / ArUco item_detector）+ `home_care_gazebo`（8.4×6.0 m 一室一厅：客厅 5.4×6.0 m + 卧室 3.0×6.0 m、P0–P3 航点（P3 为卧室床边服药提醒位）、Nav2、单臂 + 固定托盘 + 头部相机、唯一老人 A01 李爷爷（坐客厅沙发看电视，复用医护官方 `MaleVisitorSit` 去手机并改灰发/衣色）、65 寸电视模型、普通家用床 1.5×2.0 m、`elder_pose_sim` 真值位姿）。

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

- 一键全栈（仿真 + 桥 + 假手环 + 语音文本注入，演示日用）：`FULL=true bash scripts/start_all.sh`；等价于 `ros2 launch home_care_bringup home_care_full.launch.py`（参数见 `home_care_ws/src/home_care_bringup/README.md`，**未在 ROS 2 里运行过**）。
- `scripts/enter_laonainai.sh` 打开一个干净环境的交互终端。
- 没有 apt ROS 的机器仍可用 RoboStack 方式：`bash tools/setup_ros_env.sh`（约 10 GB），再 `xvfb-run -a ros2 launch home_care_gazebo home_sim.launch.py`。
- 首次启动后端自动建表。`GET /` 返回全部接口清单。
- **访问令牌与角色**：不配任何令牌 = 演示模式（匿名即管理员，只适合本机）。设备上报（`POST /api/bracelet/ingest`、`/api/person`）与文本注入（`POST /api/voice`、`/api/chat`）分别只允许管理员 / 护理及以上；老人大屏的「再说一遍 / 还没吃」走 `POST /api/elder/reply`（固定枚举）。局域网访问请配置 `HOME_CARE_TOKEN_FAMILY / _CAREGIVER / _ADMIN`（旧的 `HOME_CARE_API_TOKEN` 等价管理员），请求头 `x-api-key`，页面在 `/login` 输入一次即可；`GET /api/whoami` 查当前角色。详见 [`docs/privacy.md`](docs/privacy.md)。
- **LLM（默认关闭）**：`.env` 里同时配置 `HOME_CARE_LLM_BASE_URL / API_KEY / MODEL` 才启用（OpenAI 兼容接口）；不配置时语音全走规则意图，不发任何网络请求。关键意图（需要 / 不需要 / 呼叫 / 急停 / 取消…）只认规则，LLM 不能改判（`HOME_CARE_LLM_ALLOW_CRITICAL=1` 才可以，默认关）。
- **身份加密**：称呼与家属联系方式用 AES-256-GCM 存库，密钥在 `HOME_CARE_IDENTITY_KEY` 或自动生成的 `.secrets/identity.key`（务必备份；丢失后称呼无法恢复，需重新填写）。
- ROS 侧新包：`home_care_band`（手环：`source:=fake|bleak`）、`home_care_voice`（语音：未装 sherpa-onnx 时自动降级为文本注入）、`home_care_vision`（视觉骨架）。
- **场景精细建模**：家具由方块换成 sculta 生成的网格（沙发垫 / 扶手、桌腿、抽屉与拉手、书架里的书、水槽与龙头…），**碰撞体、户型、航点、臂座参数一律未动**（`--plain` 回退版与旧 world 逐字节一致）。重新生成：`python3 tools/sculta_models.py`（联网 `npx sculta-3d`，只用于离线生成）→ `python3 tools/build_home_world.py` → `python3 tools/check_models.py`；预览 `docs/evidence/models_preview/`。**未在 Gazebo 里运行过**，见 `home_care_ws/src/home_care_gazebo/README.md`。
- **无显示器启动**：`DISPLAY` 为空且 `GUI=false` 时自动用 `xvfb-run`（装了的话，相机可出帧）；没装 xvfb 会警告，`REQUIRE_CAMERA=1` 时直接失败。
- **登录失败限速**：强制模式下同一客户端 60 s 内出示 20 个不同错令牌，之后 60 s 凡带令牌的请求 429（近 10 分钟成功过的令牌照常）；直连共用一个桶，部署在会覆盖 `x-forwarded-for` 的反向代理后面时设 `HOME_CARE_TRUST_PROXY=1` 才按地址分桶（[`docs/privacy.md`](docs/privacy.md) §8）。
- **三幕演示自动脚本**：`python3 tools/demo_autoplay.py --act all --speed 2 --outcome need`（`--outcome declined|silent` 演另两种结局；需要后端已启动，会 reset 数据）。
- **完整打包 / 离线还原**：`bash tools/package_release.sh` → `dist/laonainai_<日期>_<哈希>.{bundle,_src.tar.gz,SHA256SUMS,README.md}`；拿到 `.bundle` 的人 `git clone <bundle> laonainai` 即得完整仓库。
- **挑战杯材料**（[`docs/competition/`](docs/competition/)）：`挑战杯项目申报书(填写稿).docx`（18 页，团队 / 学校等为【待填写】）、`答辩PPT.pptx`（14 页）、示意图 `images/*.png`；文中数字全部来自 [`docs/evidence/`](docs/evidence/) 的实测记录并标注环境，没测的写“待测”。

## 常用接口（POST 一律 `Content-Type: application/json`）

| 接口 | 说明 |
|---|---|
| `GET /api/state` | 总览（`?show_names=1` 才带称呼） |
| `POST /api/voice {text}` | 模拟语音（LLM 开启时先做 LLM 意图调和，失败回退规则；认不出且开启陪伴对话时转聊天） |
| `POST /api/chat {text}` · `GET/POST /api/llm` · `POST /api/llm/mock` | 陪伴对话（带护栏）；LLM 状态 / 切换 off·env·mock（管理员）；mock 脚本（管理员，测试用） |
| `GET /api/whoami` · `GET /api/privacy` · `GET/PUT/DELETE /api/identity/:id` | 当前角色与能力；隐私说明；身份映射（管理员，加密存储） |
| `POST /api/task {action}` | start_patrol / start_fetch / return_home / cancel / reset |
| `POST /api/med/trigger {elder_id}` · `/api/med/ack {task_id, source}` | 吃药 |
| `POST /api/health/ack {alert_id, source, then}` | `voice/screen/page` = 老人确认；`caregiver/family` = 处理完毕 |
| `POST /api/health/respond {alert_id, answer, source}` | 老人对"要不要给家里人打电话 / 打 120"的回答：`need_help` / `decline_help` / `ok`（屏幕或页面按钮，与语音同等效力） |
| `GET /api/emergency` · `POST /api/emergency/:id/ack {action, source}` | 紧急呼叫记录；家属 / 护理端 `cancel`（停止呼叫）或 `handled`（已处理） |
| `GET /api/events/stream` | SSE 实时推送 alert / emergency_call / notification / say / task 事件 |
| `GET /family` | 家属端页面：紧急横幅（拨打 120 / 停止呼叫 / 我已处理）、询问倒计时、老人手环、机器人屏幕镜像、演示控制台 |
| `GET /screen` · `/login` · `/console` | 老人大屏（按情境的大按钮）；口令登录；护理 / 管理控制台（服药 / 任务 / 巡检 / 通知 / 演示） |
| `POST /api/sim/band {mode}` · `/api/sim/fault` | 演示与故障注入 |
| `GET /api/notifications` · `/api/alerts/:id` · `/api/summary` | 家属 / 护理端 |
| `GET /api/patrol/reports/:id?format=md` · `/api/export/*.jsonl` | 导出 |
| `GET /api/metrics` | 只按实际记录统计，无样本写"待测" |
| `POST /api/robot/estop {engaged}` | 软件急停 |

## 测试

```bash
npx vitest run                                              # 引擎 + 随机压力 + 回声审计 + LLM 单测（不需要服务）
HOME_CARE_URL=http://127.0.0.1:3000 npx vitest run          # 加上 HTTP/数据库（会清空数据）
HOME_CARE_TEST_DATABASE_URL=postgresql://…5433/app_db npx vitest run tests/identity.test.ts tests/roles_http.test.ts   # 身份加密 / 角色(需第二个库)
python3 -m pytest -q home_care_ws/src/*/test               # ROS 包纯逻辑单测（不需要 ROS）
python3 tools/smoke_home_core.py --rounds 10                # 三幕连续批跑（会清空数据）
python3 tools/emergency_scenarios.py --out docs/evidence/emergency_scenarios.txt   # 紧急联系 9 项断言（会清空数据）
node tools/family_page_check.mjs --out docs/evidence      # 家属端页面浏览器实测（Firefox + geckodriver；会清空数据并截图）
node tools/family_page_check_ab.mjs --out docs/evidence   # 同上，agent-browser(Chromium)版: 没有 Firefox 的机器用
node tools/pages_check_ab.mjs --out docs/evidence          # /screen /login /console 实测(Chromium; --secured 可加一台配令牌的服务测登录)
node tools/llm_intent_eval.mjs [--mock] --out docs/evidence/llm_intent_eval_mock.txt   # 55 条改写指令评测(mock 只验证管线)
python3 tools/collect_metrics.py --out docs/evidence/metrics_cloud.txt   # 采集运行中后端的实测指标(只读)
python3 tools/check_home_geometry.py && python3 tools/arm_reachability.py
python3 tools/export_layout.py --check
python3 tools/gazebo_acceptance.py --laps 1 --fetches 3 --interrupts 1   # Gazebo 真值验收（需先 start_all）
```

改布局只改 `tools/home_layout.py`，再依次运行：`arm_reachability.py` → `export_layout.py` → `build_home_robot.py` → `build_home_world.py` → `generate_home_map.py`。

## 文档

[项目计划](docs/项目计划.md) · [架构](docs/architecture.md) · [演示脚本](docs/demo_script.md) · [指标](docs/metrics.md) · [隐私](docs/privacy.md) · [答辩提纲](docs/defense_outline.md) · [审查记录](docs/review_log.md) · [核验结论](docs/doc_issues.md) · [证据](docs/evidence/) · [来源](docs/CREDITS.md) · ROS 包说明见各包 `README.md`（[手环](home_care_ws/src/home_care_band/README.md) · [语音](home_care_ws/src/home_care_voice/README.md)）
