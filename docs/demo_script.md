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

## 备用镜头
急停:`post robot/estop '{"engaged":true}'`;抓取失败兜底:`post sim/fault '{"grasp_fail":2}'`。
