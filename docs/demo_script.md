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

## 第三幕 · 健康异常(建议在第一幕途中插入)
```bash
post sim/band '{"mode":"mild","device_id":"A01"}'   # 约 6 s 后:停车、收臂、询问
post voice '{"text":"我没事"}'                      # 确认 → 继续刚才的任务
post sim/band '{"mode":"recover","device_id":"A01"}'
post sim/band '{"mode":"urgent","device_id":"A01"}' # 不回答:15 s 后升级
curl -s "$B/api/notifications?show_names=1"
post health/ack '{"alert_id":"<见 state>","source":"caregiver"}'
post sim/band '{"mode":"recover","device_id":"A01"}'
curl -s $B/api/summary
```
口播:"单次异常不打扰;连续几秒超阈才询问;没人回应就通知家属和护理端。机器人不前往,也不做诊断。"

## 备用镜头
急停:`post robot/estop '{"engaged":true}'`;抓取失败兜底:`post sim/fault '{"grasp_fail":2}'`。
