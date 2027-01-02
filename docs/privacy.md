# 隐私说明

> 适用：颐护智伴（laonainai）后端 M5「身份映射加密 + 家属 / 护理 / 管理员字段分级」。
> 面向使用者与答辩；对应实现：`src/server/core/identity-crypto.ts`（加解密纯函数）、`src/server/identity.ts`（读写与迁移）、`src/server/api/roles.ts`（角色与令牌）、`src/server/api/dispatch.ts`（统一校验）。
> 本文只写代码里确实做到的事；"已知局限"一节列出没做到的。

## 1. 总原则

- **假名化**：业务表、事件、通知、日志里只出现编号（`A01` / `A02`）。"编号 ↔ 称呼 / 家属联系方式"单独放在 `identity.elder_identity`，并且**加密保存**。
- **默认只显示编号**：接口加 `?show_names=1` 才带称呼，而且只有家属及以上角色有效。
- **不采集人脸、图像不落盘**：人体检测只接收结构化字段，带图像或身份字段一律拒收。
- **语音只存识别后的文本**，音频不进后端。
- **最小必要保存**：原始读数与事件流只留 24 小时。
- **两种运行模式**：没配置令牌 = 演示模式（匿名即管理员，只适合本机演示）；配置了任意一个令牌 = 强制模式（按角色分级）。

## 2. 数据清单

| 数据 | 采集什么 | 用途 | 存在哪 | 保留多久 | 谁能看（强制模式） |
|---|---|---|---|---|---|
| 手环读数 | 心率、血氧、电量、是否佩戴、链路状态；只按设备编号 | 异常判定与提醒 | `public.vitals` | **24 小时**（服务每 10 分钟清一次过期行） | 原始读数：护理及以上（`GET /api/vitals`）；告警里的当前值：家属及以上 |
| 告警与处理记录 | 类型、级别、状态、谁确认、升级 / 恢复时间、询问与倒计时阶段 | "降噪—确认—升级"与处理时间线 | `public.alerts`、`alert_events` | 直到 `reset`（默认清空；`keep_history=true` 则保留） | 家属及以上 |
| 紧急呼叫记录 | 触发原因（老人同意 / 沉默 / 护理代拨）、渠道（家属 / 120）、状态 | 紧急联系流程回溯 | `public.emergency_calls` | 直到 `reset` | 家属及以上 |
| 服药计划与记录 | 计划、提醒时间、确认 / 拒绝 / 升级 | 提醒与通知 | `public.med_schedules`、`med_logs` | 直到 `reset`（计划在 `reset` 时恢复默认） | 读计划：家属及以上；改计划：护理及以上 |
| 任务与巡检 | 任务类型、状态、阶段、到点记录、巡检报告 | 执行与指标 | `public.tasks`、`task_events`、`patrol_logs`、`patrol_reports` | 直到 `reset` | 家属及以上；导出：护理及以上 |
| 通知 | 面向家属 / 护理的通知卡片（标题、正文，只含编号） | 家属端展示 | `public.notifications` | 直到 `reset` | 家属及以上 |
| 事件流 | 引擎事件：状态变化、机器人播报、语音原话 `voice_in`、对话 `llm_chat`、`identity_changed` / `identity_deleted`（**只带编号**） | 调试与回放 | `public.events` | **24 小时** | 护理及以上（`GET /api/events`） |
| 语音 | 识别后的指令文本（≤ 100 字） | 意图解析 | 只进 `events` 的 `voice_in`；**音频不落盘** | 24 小时（随事件流） | 护理及以上 |
| 人体检测 | 是否有人、框、距离、朝向、姿态、手势、临时跟踪号 | 递送前确认、减速 | 引擎内存状态（被下一帧覆盖） | 不单独保存 | 家属及以上（`state.person`） |
| LLM 对话 | 老人原话、模型回复（≤ 120 字）、4 个状态标志 | 陪伴对话 / 意图 | `events` 的 `llm_chat`；进程内存里最近 4 轮（10 分钟内，**按 角色 + 调用方 各存一份**） | 24 小时（随事件流） | 护理及以上；**LLM 默认关闭** |
| **身份映射** | 编号 ↔ 称呼、家属联系方式 | 界面显示称呼 | `identity.elder_identity`，**AES-256-GCM 加密** | 直到管理员删除（`reset` 只补缺、不覆盖） | 称呼：家属及以上（`?show_names=1`）；**联系方式：仅管理员**（`GET /api/identity`） |
| 本地 JSONL | 通知与巡检日志（只含编号） | 文档要求的落地记录 | `logs/notifications.jsonl`、`logs/patrol.jsonl`（不入 git） | **不自动清理**，需手动删除 | 有主机文件权限的人 |
| 身份映射密钥 | 32 字节随机数 | 加解密 | 环境变量 `HOME_CARE_IDENTITY_KEY`，或 `.secrets/identity.key`（权限 0600，不入 git） | 长期 | 仅服务进程与运维 |

演示模式（没配令牌）下所有人都是管理员，"谁能看"一列失去约束作用，所以**对外或局域网访问必须配置令牌**。

## 3. 身份映射加密设计

**为什么加密**：编号本身不指向具体的人；只要"编号 ↔ 称呼 / 联系方式"这份映射保密，拿到数据库或备份的人只能看到"A01 心率偏快"。映射是唯一能把编号对应到人的数据，所以它单独存放并加密——数据库泄露、备份外流时泄露的是密文。

**算法与格式**：AES-256-GCM（认证加密：密文被改动、被挪到别的行或别的字段都解不开）。每个值独立随机 12 字节 IV，附 16 字节校验标签。存储格式是文本 `v1:<iv base64>:<密文 base64>:<tag base64>`，所以老库的 text 列不用迁移。

**绑定行与字段（AAD）**：加密时把 `identity:elder_identity:<编号>:<字段>` 作为附加认证数据。把 A01 的称呼密文复制到 A02 那一行、或把称呼密文复制到联系方式列，解密都会失败，接口按"称呼不可用"处理。

**密钥来源**（二选一，环境变量优先）：

1. `HOME_CARE_IDENTITY_KEY`：32 字节的 base64（`openssl rand -base64 32`）或 64 位十六进制。格式不对就按"密钥不可用"处理，不猜。
2. 密钥文件：默认 `<工作目录>/.secrets/identity.key`，可用 `HOME_CARE_IDENTITY_KEY_FILE` 改路径。文件不存在时自动生成 32 个随机字节，权限 `0600`（目录 `0700`）。文件内容可以是 32 字节原始数据，也可以是 base64 / hex 文本。

多进程同时首次启动时用独占创建（`wx`）：只有一个进程写入，其余读现成的；读到空文件或半截文件（别的进程正在写）就每 50 ms 重读、最多等 1 秒。放了很久仍不完整就判为损坏并明确报错，**不会悄悄重建**——重建等于丢掉旧密钥。

**老数据自动加密（惰性迁移）**：升级前写入的明文行照常可读（兼容老库）。服务启动后第一次推进引擎（`withEngine()`）或 `resetAll()` 时，自动把所有明文称呼、非空联系方式加密回写。迁移是幂等的，进程内只做一次；回写用"比较并交换"，不会覆盖同时发生的管理员修改。新写入（演示映射的播种、`PUT /api/identity/:id`）直接是密文。

**丢失或更换密钥的后果**：用旧密钥加密的行解不开，接口里**只显示编号**；不会报错、不会 500，告警、紧急联系等其它功能不受影响；服务日志提示一次（提示里不含明文）。

- 找回原密钥（放回文件或设到 `HOME_CARE_IDENTITY_KEY`）→ 重启后称呼立即恢复。密文不会被新密钥"重新加密"，所以换回去总能恢复。
- 找不回 → 该行无法恢复，由管理员重新填写（`PUT /api/identity/:id`）。**`reset` 不会让称呼回来**：映射行还在、只是解不开，`reset` 只补缺不覆盖；演示映射（张奶奶 / 李爷爷）也一样要重新填写。所以删掉 `.secrets/` 之后重跑既有演示或回归测试，会看到"只显示编号"——这是设计行为，不是故障。

**明文只出现在两个地方**：管理员的 `GET / PUT /api/identity` 的请求与响应；家属及以上请求 `?show_names=1` 时响应里的称呼字段。事件与日志只有编号（`identity_changed { elderId }`、`identity_deleted { elderId }`）。

**备份**：密钥和数据库备份分开存放。`pg_dump` 出来的只有密文；没有密钥的备份泄露不暴露称呼。丢了密钥的备份等于丢了称呼，需要重新填写。

## 4. 角色权限矩阵

| | 演示模式（未配置任何令牌） | 强制模式（配置了任意一个令牌） |
|---|---|---|
| 匿名请求 | 即管理员，全部接口可用 | 只有 `GET /api/whoami`、`GET /api/privacy`；其余一律 401（包括不存在的路径） |
| 令牌错误的请求 | 忽略，按管理员处理 | 401 |
| 角色不够 | 不存在这种情况 | 403，消息写明需要哪个角色 |
| `?show_names=1` | 返回称呼 | 家属及以上才返回；更低角色静默忽略（与不加参数一样） |
| 适用场景 | 本机演示、自动化测试 | 局域网或对外访问 |

| 角色 | 级别 | 由哪个环境变量代表 | 能做什么 |
|---|---|---|---|
| 匿名 anonymous | 0 | （没带令牌或令牌不对） | 只能看 `whoami` / `privacy` |
| 家属 family | 1 | `HOME_CARE_TOKEN_FAMILY` | 总览（含称呼）、通知（含称呼）、告警与详情、任务、巡检报告、当日摘要、紧急呼叫记录、确认告警 / 停止呼叫 / 代答、语音指令 |
| 护理 caregiver | 2 | `HOME_CARE_TOKEN_CAREGIVER` | 家属的全部，另加原始读数、事件流、两个导出、修改服药计划 |
| 管理员 admin | 3 | `HOME_CARE_TOKEN_ADMIN`，或旧令牌 `HOME_CARE_API_TOKEN` | 护理的全部，另加仿真、`reset`、演示参数、执行器切换、LLM 切换、身份映射（含联系方式） |

请求头：`x-api-key: <令牌>`，或 `Authorization: Bearer <令牌>`。令牌**每次请求都重新读取**，运行中修改进程环境立即生效；比较用常量时间比较（`timingSafeEqual`，长度不同直接判否）。同一请求命中多个令牌取最高角色。

接口分级（`GET /api/whoami` 返回当前请求的 `role` / `level` / `capabilities`；`GET /` 列出全部接口）：

| 最低角色 | 接口 |
|---|---|
| 公开（不看令牌） | `GET /api/whoami`、`GET /api/privacy`（根路径 `GET /` 与 `GET /api/health` 不经鉴权） |
| ≥ 家属（未特别标注的接口都在这一级） | `GET state`、`notifications`、`alerts`、`alerts/:id`、`emergency`、`tasks`、`tasks/:id`、`med/logs`、`patrol/logs`、`patrol/reports(/:id)`、`summary`、`metrics`、`config`、`layout`、`llm`（只读状态）、`events/stream`（SSE）、`robot/action`；`POST elder/reply`（老人大屏的固定回答：再说一遍 / 还没吃，只认枚举）、`task`、`fetch/confirm`、`fetch/taken`、`med/trigger`、`med/ack`、`health/ack`、`health/respond`、`emergency/:id/ack`、`notifications/:id/read`、`robot/estop` |
| ≥ 护理 | `GET vitals`、`events`、`export/notifications.jsonl`、`export/patrol.jsonl`；`PUT med/schedules`；`POST voice`、`chat`（文本注入等同老人开口，能触发呼叫 / 取消等关键动作，家属令牌不可用；老人大屏走 `elder/reply`） |
| = 管理员 | `POST sim/band`、`sim/fault`、`sim/step`、`reset`、`config/reset`、`robot/mode`、`llm`、`llm/mock`、`bracelet/ingest`、`person`、`robot/action-result`（设备上报：只有机器人桥 / 手环节点；伪造读数能触发健康告警，伪造动作结果会让引擎按假位姿继续）；`PATCH config`；`GET identity`、`PUT identity/:id`、`DELETE identity/:id` |

旧的 `HOME_CARE_API_TOKEN` 继续有效，等价管理员：ROS bridge 和 `tools/` 下的脚本不用改。只设它、不设三个新令牌时，行为与升级前一致——其它请求一律 401。

管理员维护身份映射：

```bash
# 看明文清单（称呼 / 联系方式；legacy=true 表示仍是旧版明文，服务下一次推进引擎时会自动加密）
curl -s -H 'x-api-key: <管理员令牌>' localhost:3000/api/identity
# 新增 / 修改：落库即密文；路径里的编号必须与 elder_id 一致；family_contact 省略或 "" = 清空
curl -s -X PUT -H 'x-api-key: <管理员令牌>' -H 'content-type: application/json' \
  localhost:3000/api/identity/A01 -d '{"elder_id":"A01","display_name":"王奶奶","family_contact":"女儿 138****0000"}'
# 删除：之后只显示编号
curl -s -X DELETE -H 'x-api-key: <管理员令牌>' localhost:3000/api/identity/A01
```

## 5. 语音

- 后端只接收识别后的文本（`POST /api/voice {text}`，≤ 100 字）；音频从不进入后端，也不写数据库。
- 文本只用于执行固定指令，**不作为身份认证**；机器人的播报与老人的指令在事件流里各记一条（`say` / `voice_in`），24 小时后随事件流删除。
- 音频的采集与识别在语音节点里完成，约定为只在内存中处理、不落盘；这部分属于 M2（语音闭环），以其模块实现为准。
- 不做声纹识别，不用声音判断"是谁在说话"。

## 6. LLM 对话

- **默认关闭**：`.env` 里没有同时配置 `HOME_CARE_LLM_BASE_URL` / `HOME_CARE_LLM_API_KEY` / `HOME_CARE_LLM_MODEL` 时，不会发出任何请求，规则意图照常跑通三幕。
- 开启后，**老人的原话会发到所配置的服务商**（任何 OpenAI 兼容接口）。发给模型的上下文只有：这句话、**同一调用方**（角色 + 令牌指纹）最近 4 轮对话（仅进程内存，按会话各存一份，10 分钟后丢弃；别的令牌注入的原话不会进入这次请求，最多 50 个会话）、4 个状态标志（未处理告警数、待确认服药数、当前任务类型、是否急停）。**不含称呼、联系方式、读数值**。
- 护栏：不诊断、不给剂量、不问个人信息；症状类回复转"不舒服"流程，要人帮忙转呼叫帮助；模型回复先过播报安全检查。
- 管理员可随时 `POST /api/llm {"mode":"off"}` 关闭（重启后恢复 `.env` 的设置）。

## 7. 保留与删除

| 做法 | 效果 |
|---|---|
| 等待 24 小时 | 原始读数（`vitals`）与事件流（`events`，含语音原话、对话记录）自动删除 |
| `POST /api/reset`（管理员） | 清空告警、呼叫、服药记录、任务、巡检、通知等**全部业务表**，开新一轮；身份映射**保留**，只补回被删除的演示映射（张奶奶 / 李爷爷） |
| `POST /api/reset {"keep_history":true}` | 开新一轮但保留历史 |
| `DELETE /api/identity/:id`（管理员） | 删除该编号的映射，之后只显示编号；事件里只记 `identity_deleted { elderId }` |
| `logs/*.jsonl` | 不自动清理，按需手动删除 |

## 8. 已知局限

- **演示令牌**：不配置任何令牌时匿名即管理员，所有接口（含 `reset`、身份映射）都可访问。只适合本机演示；局域网访问必须配置令牌。
- **没有 HTTPS**：令牌与明文称呼在网络上明文传输。只应在可信局域网使用；对外提供服务须在前面加 TLS 反向代理。
- **仿真验证**：角色分级与加密在进程内集成测试与单测里验证，未在真实部署、真实手环、真实电话线路上验证。
- **密钥与数据库通常在同一台主机**：加密保护的是"数据库或备份泄露"的场景，防不了拿到主机权限的人。密钥文件应与数据库备份分开保存。
- **登录失败限速（内存、单进程）；仍没有审计**：令牌靠长度防猜（请用 32 字节随机值）。强制模式下（配置了任意一个令牌），服务按**客户端地址**统计"出示了令牌却没命中"的请求：**60 s 滑动窗口内出现 20 个不同的错令牌**（同一个错令牌在窗口内只算一次，内存里只记令牌的 SHA-256 前 16 位、不存令牌本身），之后 **60 s** 内该地址带令牌的请求一律 `429 too_many_attempts`（"口令尝试次数过多，请一分钟后再试"）、不再比对令牌——**唯一的例外是封禁前 10 分钟内用正确令牌成功访问过的令牌**（内存里同样只记指纹），它们照常放行：已经登录的家属页面与机器人后端桥不会被别人的错令牌连累；穷举者的每个猜测从没成功过，封禁期内照样得不到答复，限速对穷举仍然有效。封禁开始后才第一次出示的正确令牌也要等封禁过去。不带令牌的请求完全不受影响（公开接口照常 200，受保护接口照常 401）。演示模式不计、不限。地址怎么取：
  - **默认（直连，或代理不覆盖该头）不认 `x-forwarded-for`，所有客户端共用 `local` 一个桶**。直连时请求头完全由客户端决定，该头想填什么就填什么——认它的话每个请求换一个地址就永远凑不满 20 次，限速形同虚设。代价是任何一处出示 20 个不同的错令牌会触发一分钟封禁，其间该桶里"近 10 分钟没成功过"的带令牌访问都被 429（可被用来打扰新登录的人；已登录的页面与机器人桥不受影响，见上）。浏览器里存着**过期令牌**的页面反复轮询只算 1 次，不会连累别人（穷举必然要换令牌，照样被拦）；`/family` 的口令输入框仍是回车 / 失焦才保存，避免半截令牌被当成失败。被封禁时页面显示"口令尝试次数过多"的横幅，数据停在旧的那一刻，一分钟后自动恢复（SSE 被拒后 30 s 重试）。机器人后端桥（`HOME_CARE_API_TOKEN`）的请求也在同一个桶里：它的令牌一直在成功，封禁期内照常放行；只有封禁开始后才第一次出现的令牌会被 429、当次请求按失败丢弃。
  - **部署在反向代理后面、且代理会用真实客户端地址覆盖 `x-forwarded-for` 时，设 `HOME_CARE_TRUST_PROXY=1`** 才按该头的第一个地址分桶。服务只看第一个地址，它必须由代理填、不能是客户端自带的值：经 `nginx` 等代理时用覆盖式写法（`proxy_set_header X-Forwarded-For $remote_addr;`），不要用"追加"（`$proxy_add_x_forwarded_for`）——那样第一个值仍由客户端决定，换个伪造的头就能绕过计数。设了这个变量却没有这样的代理，等于把限速的计数交给客户端决定。
  - 记录只在内存里，重启即清；地址条目上限 1000、成功过的指纹上限 500。封禁开始时记一条**只含地址、不含令牌**的日志；"谁在什么时候改了身份映射"仍然没有审计（只有带编号的事件）。
- **SSE 不能带请求头**：浏览器的 `EventSource` 无法附带 `x-api-key`。服务端只对 `GET /api/events/stream` 这一个接口认查询参数 `?token=<令牌>`（`/family`、`/screen`、`/console` 页面会自动带上）。令牌会出现在反向代理的访问日志里，只宜局域网 / 演示用；令牌不对时页面退回每秒轮询。浏览器对非 200 的 SSE 响应（401、429、服务没起）只报一次错误然后永久关闭、不会自己重连，`/family`、`/screen`、`/console` 页面 30 s 后再试一次（重试时重新取令牌）；短暂断线由浏览器自己重连。登录失败限速的封禁期内，SSE 的 `?token=` 同样得到 429（SSE 带错令牌也计入失败次数）。
- **`DELETE` 方法**：`src/app/api/[...path]/route.ts` 已同时导出 `DELETE`，`DELETE /api/identity/:id`（管理员）可经 HTTP 调用。
- **运维**：`POST /api/identity/migrate`（管理员）强制再跑一次"明文 → 密文"迁移（用 SQL 导入老数据后调用；平时启动后自动做一次）。密钥文件若是 0 字节的空壳（上次启动被杀留下），放了 1 s 以上会自动删掉重建——**重建后旧密文解不开**，由管理员重新填写。
- **根路径 `GET /`**：配置了令牌后匿名只得到基本说明，不再列出接口清单。
- **日志**：后端与 ROS 节点的默认日志级别不写识别出的原话与原始读数（`debug` 级别才有）。
- **`task {action:"reset"}` 与 `reset` 等价**，强制模式下同样只允许管理员（家属调用得到 403）；演示模式下照旧匿名可用。

## 9. 如何验证

```bash
# 纯单测：加解密往返、AAD（篡改 / 换行 / 换字段）、旧版明文、密钥解析、角色矩阵、接口最低角色表（20 个用例，不需要数据库）
npx vitest run tests/identity.test.ts

# 进程内 HTTP 集成：演示模式基线、密文落库、惰性迁移、换密钥、强制模式各级 200 / 401 / 403（20 个用例；需要一个空的专用测试库，会清空它）
PGPORT=5433 PGDATADIR=$PWD/.pgdata-t4 node scripts/start_db.mjs   # 另开一个终端，仅供测试
HOME_CARE_TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5433/app_db npx vitest run tests/roles_http.test.ts

# 服务运行中（默认 5432 库）：
curl -s localhost:3000/api/whoami                         # 演示模式 → enforced:false, role:"admin"
curl -s localhost:3000/api/state | grep -c 张奶奶          # 0：默认只显示编号
curl -s 'localhost:3000/api/state?show_names=1' | grep -o 张奶奶   # 有称呼
curl -s localhost:3000/api/privacy | grep -o '"identity_encrypted":[a-z]*\|"identity_key_source":"[a-z]*"\|"roles_enforced":[a-z]*'
ls -l .secrets/identity.key                               # -rw-------（权限 0600）
# 库里是密文，不是明文：
node --env-file=.env -e 'const {Pool}=require("pg");const p=new Pool({connectionString:process.env.DATABASE_URL});p.query("select elder_id,left(display_name,3) d,left(family_contact,3) f from identity.elder_identity order by 1").then(r=>{console.table(r.rows);return p.end()})'

# 强制模式：在 .env 里设置 HOME_CARE_TOKEN_FAMILY / _CAREGIVER / _ADMIN 后重启，再看
curl -s -o /dev/null -w '%{http_code}\n' localhost:3000/api/state                                      # 401 匿名
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-api-key: <家属令牌>' localhost:3000/api/vitals       # 403 家属
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-api-key: <护理令牌>' localhost:3000/api/vitals       # 200 护理
curl -s -o /dev/null -w '%{http_code}\n' -H 'x-api-key: <家属令牌>' localhost:3000/api/identity    # 403 联系方式只给管理员
curl -s            -H 'x-api-key: <家属令牌>' localhost:3000/api/whoami                                # role:"family", capabilities.rawVitals:false
```
