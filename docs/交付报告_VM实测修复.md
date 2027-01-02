# 交付报告 · VM 实测 F1–F12 修复 + 精细建模（2027-01-02）

> 背景：用户在 VMware Ubuntu 22.04（ROS 2 Humble / Gazebo Classic 11）对云端包 `9fe60a4` 做了两轮全量实测，核心链路全通，但复现了 F1–F12。本轮在 `agent/m2-m7` 上逐条修复，并按用户要求用 sculta 做了更精细的场景建模。
> 环境：z.ai 云端沙箱（**无 ROS 2 / Gazebo**）。launch / 脚本 / 网格类改动只做了静态阅读 + 桩模块单测 + 预览渲染，**未在 ROS 2 里运行过**，需用户在 VM 上复测（步骤见 §5）。

## 1. 缺陷逐条结果

| 编号 | 修了吗 | 改动与证据 |
|---|---|---|
| F10 `FULL=true` 22 s 崩溃 | ✅ | 根因：`GroupAction(condition=PythonExpression(...))` 把 Substitution 当 Condition。改 `LaunchConfigurationNotEquals("band","none")`；桩模块按 Humble 导出面重造，加"condition 必须是 Condition 实例"类型契约（修前 5 失败 → 修后 66 通过）。`036db43` |
| F11 `band.launch.py` 空参数 | ✅ | `OpaqueFunction` 取值后拼 `-p name:=value`，空值不传；新增 `test_band_launch.py` 9 例。`036db43` |
| F10 补充：`start_all.sh` 误报完成 | ✅ | FULL 模式等过 `NODE_DELAY_S + 5 s` 再复查 gzserver / launch 进程 / 手环与语音节点；launch 启动即崩时快速失败。`036db43` |
| F2 重复呼叫 / 重复拨 120 | ✅ | 已升级告警掉线恢复后只补提示、不再询问；同一告警同时只保留一条进行中的呼叫。`engine.test` F2 两例、`emergency_scenarios` 8a。`f3fb8d6` |
| F5 告警 / 呼叫状态不一致 | ✅ | escalate 写回 `emergencyCallId`；再答"需要"记 `elder_reiterated_need` + 通知；"标记已处理"联动呼叫 handled；语音"需要"在升级后走告警回答路径（不另起一条呼叫帮助）；家属点"我已处理"后呼叫帮助告警随后关闭。`f3fb8d6` |
| F3 计划冲突静默丢弃 | ✅ | 排队 `deferredSchedules` + 通知护理端，前一个结束后补发，最多 60 分钟；同一剂不提醒两次。`f3fb8d6` |
| F4 途中"我吃了"被确认 | ✅ | 老人侧只在提醒已送到（phase = waiting）才确认，途中答"我还在路上, 到了您身边再说一声"。`f3fb8d6` |
| F8 家属令牌可调 ingest / voice | ✅ | `bracelet/ingest`、`person`、`robot/action-result` → 管理员；`voice`、`chat` → 护理及以上；老人大屏新增 `POST /api/elder/reply`（固定枚举，家属可用）。curl 实测：家属 403 / 管理员 200。`3d7a355` |
| F6 LLM 对话上下文共享 | ✅ | 按"角色 + 令牌指纹"分会话各存一份（上限 50），进程内 HTTP 用例复现并验证。`3d7a355` |
| F7 bridge 回调内同步 HTTP | ✅ | Poster / ActionFeed / EventFeed 后台线程，tick 不做 HTTP；交叉审查又修掉两处"执行结果永远发不回"的竞态。单测 15 项。`0f3d6df` |
| F9 `stop_all.sh` 误杀 | ✅ | 解析 `/proc/<pid>/cmdline` 精确匹配（含 python console_script 形态），跳过自己 / 父链 / 同组。`036db43` |
| F12 无 DISPLAY 相机无帧 | ✅ | 无 DISPLAY 时自动 `xvfb-run`（装了的话）；没装则醒目警告，`REQUIRE_CAMERA=1` 直接失败；GUI/RVIZ 无 DISPLAY 报错。`036db43` |
| F1 仓库仍是 public | ❌ 需用户 | 沙箱没有权限改可见性：请到 GitHub → Settings → General → Danger Zone → Change visibility → Private。 |

两名交叉审查员（R5 / R6）互不见对方报告独立复审，又抓出 13 处问题并修复，清单见 `docs/review_log.md` 第 10 轮。

## 2. 精细建模（sculta）

- `tools/sculta_models.py` 用 `npx sculta-3d@0.6.0`（MIT）的 Sculta-Pipe 给 9 件家具建模：沙发（座垫 / 靠背垫 / 扶手 / 短脚）、茶几与餐桌（桌面 + 腿）、电视柜（柜门 / 拉手 / 顶板）、床头柜（两层抽屉 / 拉手）、书架（隔板 + 4 色书）、餐边柜、厨房台面（挖出水槽 + 盆 + 矮龙头）、充电座。34 个网格、合计 3 132 个三角形（预算 25 000），软渲染 VM 也吃得消。
- **只换视觉**：所有 `<collision>`、`<pose>`、质量 / 摩擦 / 接触参数与旧 world 逐字节一致（`--plain` 回退版与 HEAD 的 sha256 相同）；`home_layout.py`、地图、导航参数、臂座参数、可抓取物与 ArUco 标记板全部未动。
- 检查：`tools/check_models.py` 188 项通过（部件包围盒 ⊆ 碰撞盒、三角形预算、uri 存在）；预览图 `docs/evidence/models_preview/*.png` 与整体 `models_scene_cloud.png`（numpy 软光栅，**不是 Gazebo 渲染**）。
- 重新生成 / 回退：`python3 tools/sculta_models.py`（需联网 `npx`，只用于离线生成）→ `python3 tools/build_home_world.py`（`--plain` = 旧方块版）→ `python3 tools/check_models.py`。
- **未在 Gazebo 里运行过**。

## 3. 全量回归（云端沙箱，真实输出）

| 项 | 结果 |
|---|---|
| `npx tsc --noEmit && npm run lint && npm run build` | 0 报错 / 0 / `✓ Compiled successfully` |
| vitest（9 文件，含 HTTP + 专用库） | **378/378**（引擎 218 · LLM 68 · 播报审计 4 · 随机压力 1 · 身份 20 · 角色 36 · SSE 7 · HTTP 10 + 14） |
| pytest（ROS 包纯逻辑） | **342/342**（band 136 · bringup 66 · voice 63 · vision 56 · bridge 15 · gazebo 6） |
| 三幕冒烟 10 轮（后端仿真） | 10/10，16 s，停车延迟 0 ms |
| 紧急联系场景 | **14/14**（第 8 组 = 已升级不重复呼叫 / 再答需要留痕 / 标记已处理联动呼叫） |
| 改写指令评测（mock） | 55/55；规则单独 54/55（真实模型待测） |
| 三幕自动演示 | 3/3 幕 |
| 家属端页面（Chromium） | 8/8；横幅最大 259 ms |
| 大屏 / 登录 / 控制台（含配令牌服务） | **14/14**；S5 加测【还没吃】走 `elder/reply` |
| 限速 + 角色（第二个服务 curl） | 家属 ingest / voice / person / action-result 403；第 20 个不同错令牌 429；成功过的令牌 200；60 s 后恢复 |
| 几何 / 臂可达 / 布局导出 / 网格检查 | 全部通过 / 188 项 |
| 假手环链路 / 指标采集 | 8 项全过 / 巡检 4/4、取物 1/1 |

**未运行**：`FULL=true bash scripts/start_all.sh`、`ros2 launch home_care_band band.launch.py`、`bash scripts/stop_all.sh` 本体、Gazebo 里的精细网格渲染、真实 LLM / 麦克风 / 手环、Firefox 版页面脚本。

## 4. 本轮 commit（`agent/m2-m7`，从旧到新）

`f3fb8d6` core F2–F5 · `3d7a355` api F6/F8 · `0f3d6df` bridge F7 · `036db43` 启动链 F9–F12 · `88173cc` 精细建模 · 其后 `docs:` 提交 = 本报告 + 证据 + 数字同步 + 申报书 / PPT；`HEAD` 见 `dist/laonainai_*.README.md` 与 `SHA256SUMS`。

## 5. 需要你在 VM 上复测的（按顺序）

```bash
cd ~/laonainai && git pull            # 或用本轮 .bundle 还原
npm install && npm run build && source scripts/env.sh
(cd home_care_ws && colcon build --symlink-install)     # 精细网格在 install/ 里, 必须 rebuild
FULL=true DISPLAY=:0 bash scripts/start_all.sh           # F10 / F11 / 就绪判定: 应等到手环与语音节点出现再报"完成"
ros2 launch home_care_band band.launch.py               # F11: 默认 fake 应能起
bash scripts/stop_all.sh                                # F9: 只停本仓库进程
DISPLAY= bash scripts/start_all.sh                      # F12: 无显示器时提示 xvfb / 警告
GUI=true bash scripts/start_all.sh                      # 看精细家具: 破面 / 穿模 / 实时率不低于 0.89
python3 tools/gazebo_acceptance.py --laps 1             # 精细版 world 下巡检仍通过
python3 tools/emergency_scenarios.py                    # 应 14/14
```

## 6. 需要你决定

1. **F1**：把 `R-liki/laonainai` 改为 Private（README 要求"保持私有"，本轮代码由你的 runner 推上去时仓库仍是 public）。
2. 合并进 `main`：建议本地审阅后 `git merge --no-ff agent/m2-m7` 再 push。
3. 建模只做了家具；老人模型（官方 actor / Fuel 的卧床老人）与机器人本体未动 —— 如需进一步细化（例如换掉许可未明的卧床老人模型、机器人外壳），告诉我范围。
4. 竞赛材料已同步：申报书 docx 与答辩 PPT 的数字改为 378 / 342 / 63 / 14 / 259 ms，PPT 第 5、7 页示意图里嵌的旧数字（"9/9"、"vitest 360/360"）按原字号原位置改写（生成脚本随旧沙箱丢失，是像素级修补，重渲染 14 页无版式变化）。
