# 三幕演示脚本(后端版,实时时钟)

```bash
B=http://127.0.0.1:3000
post() { local body="$2"; [ -z "$body" ] && body='{}'; curl -s -X POST $B/api/$1 -H 'content-type: application/json' -d "$body"; echo; }
post reset
watch -n1 "curl -s $B/api/state"        # 另开一个终端看状态
```

## 开场 · 定点巡检(约 1.5 分钟)
口播:"它每到一个点停 3 秒,读一次手环,记一条日志,走完出一份报告。"
```bash
post task '{"action":"start_patrol"}'
curl -s $B/api/patrol/reports
```

## 第一幕 · 帮我拿遥控器
```bash
post voice '{"text":"帮我拿遥控器"}'     # 等 activeTask.phase = confirm(约 15 s)
post voice '{"text":"是的"}'             # 抓取 → 托盘 → P2
post voice '{"text":"拿到了"}'
```
口播:"只拿固定位置的指定物品,拿之前先问一句。"

## 第二幕 · 吃药提醒
```bash
post med/trigger '{"elder_id":"A02"}'    # 到 P3 后播报
post voice '{"text":"我吃了"}'           # 确认分支
post med/trigger '{"elder_id":"A02"}'    # 再来一次:不回答,15 s 再提醒,30 s 通知
curl -s $B/api/notifications
```
口播:"只提醒、确认、通知,不判断剂量,不发药。"

## 第三幕 · 健康异常(建议在第一幕途中插入;三种结局任选,或连着演)
先打开家属端页面(手机 / 另一台电脑用本机局域网 IP):`http://<主机>:3000/family`,页面底部的"演示控制台"可以直接点手环模式和老人回答,不用敲命令。
```bash
post sim/band '{"mode":"mild","device_id":"A01"}'   # 约 6 s 后:停车、收臂、询问"要不要给家里人打电话或打急救电话"
#   页面同时弹出琥珀色横幅"机器人正在询问老人是否需要联系家属",15 s 后进入 10 s 拨号倒计时(屏幕和页面都显示剩余秒数)

# 结局 A:老人说不需要 → 不联系、不拨 120,机器人继续刚才的任务
post voice '{"text":"不需要"}'
# 结局 B:老人说需要 → 立即通知家属 + 紧急呼叫(家属 + 120);家属端页面弹出红色横幅:拨打 120 / 停止呼叫 / 我已处理
post voice '{"text":"需要"}'
curl -s $B/api/emergency                                   # 一条 trigger=accepted 的呼叫记录
post emergency/<callId>/ack '{"action":"cancel","source":"family"}'   # 家属按"停止呼叫"
# 结局 C:老人沉默 → 15 s 询问 + 10 s 倒计时后,自动通知家属 + 拨 120(trigger=silent)
#   (上面两行都不执行,等 30 s 即可;倒计时期间说"不需要"仍可取消)

post voice '{"text":"我没事"}'                   # 也可以直接确认"身体无碍"(不升级)
post sim/band '{"mode":"recover","device_id":"A01"}'
curl -s "$B/api/notifications?show_names=1"      # 对比:结局 A 没有紧急通知,B / C 各一条
post health/ack '{"alert_id":"<见 state>","source":"caregiver"}'
curl -s $B/api/summary
```
口播:"先问老人。说不需要,就不联系任何人;说需要,马上通知家属并呼叫 120;没回应,倒计时结束才联系。全程有记录,家属可以随时停止呼叫。机器人不前往,也不做诊断。"

## 加演 · 老人大屏 / 登录 / 控制台 / LLM(每段 1 分钟内)

```bash
# 老人大屏: 打开 /screen, 机器人问什么, 屏幕上就只出现那一组大按钮(需要 / 不需要 / 我没事、是 / 不是、我吃了 / 还没吃、拿到了)
#   点按钮 = 说话同等效力; 右上角 A− / A+ 放大整页字号
open http://127.0.0.1:3000/screen
# 控制台: /console 六个页签(总览 / 服药记录 / 任务历史 / 巡检报告 / 通知记录 / 演示控制台); 底部可切手动 / 实时时钟
open http://127.0.0.1:3000/console
# 口令登录(演示模式未配令牌, 只演示提示; 要演登录需在 .env 配 HOME_CARE_TOKEN_* 后重启)
open http://127.0.0.1:3000/login
```

口播:"页面上的按钮和语音是同一条路: 老人在大屏上按"不需要", 引擎收到的与说"不需要"完全一样。配置了口令之后, 家属 / 护理 / 管理员看到的接口按角色放开, 称呼和联系方式加密存库。"

```bash
# LLM(默认关闭): 运行期切到 mock 演示"规则认不出的说法被 LLM 认出"; 没有真实密钥时只演示 mock, 真实模型需在 .env 配置后重启
post llm '{"mode":"mock"}'
post llm/mock '{"kind":"intent","response":"{\"intent\":\"start_patrol\",\"confidence\":0.95}"}'
post voice '{"text":"去把家里检查一遍"}'          # 规则认不出 → LLM 改判普通意图 → 开始巡检
get events?type=voice_in&limit=5                   # 事件带 via=llm_override / reconcile=override
post voice '{"text":"不需要"}'                     # 关键意图: LLM 说什么都不算(没脚本 → 默认应答被否决)
post llm '{"mode":"off"}'                          # 演完务必关掉
```

口播:"大模型只是可选的外挂: 默认不配、不开; 开了之后, 涉及要不要通知家属、要不要急停这类关键意图, 仍然只认规则。模型说错、超时、输出不合法, 都退回规则, 三幕照常。"

## 备用镜头
急停:`post robot/estop '{"engaged":true}'`;抓取失败兜底:`post sim/fault '{"grasp_fail":2}'`。
语音包(目标机):`ros2 topic pub -1 /home/voice/text std_msgs/msg/String "{data: 帮我拿遥控器}"`(文本注入, 等同 `post voice`);WAV:`ros2 topic pub -1 /home/voice/wav ...`见 `home_care_voice/README.md`。
