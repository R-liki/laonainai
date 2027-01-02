# home_care_band — 手环 BLE 接入层

把手环的**心率 / 血氧 / 电量**按固定频率发布到 `/home/bracelet/health`（`std_msgs/String`，内容是 JSON），
桥接节点 `home_care_bridge` 把该话题原样 POST 到 `/api/bracelet/ingest`。手环数据只带**设备编号**（`A01` / `A02`），不携带姓名。

```
手环(BLE) ─notify─▶ BleakBandSource ─field─▶ SampleMerger ─sample()─▶ band_node ─String(JSON)─▶ /home/bracelet/health
FakeBandSource(假数据源) ──────────────────┘                                     │
                                                                   bridge_node ▶ POST /api/bracelet/ingest
```

本机没有蓝牙、没装 bleak，也没有 ROS：**本机只能跑假后端单测，真机蓝牙与 rclpy 节点运行都要到目标机再验**（见末尾）。

## 包结构

| 路径 | 作用 |
|---|---|
| `home_care_band/gatt.py` | GATT UUID 常量 + 纯解析函数（无 IO，不依赖 bleak） |
| `home_care_band/band_source.py` | `BandSource` 抽象接口、`SampleMerger`（合并字段、超时）、`BandSample.to_ingest_json()` |
| `home_care_band/ble_adapter.py` | `BleakBandSource`：用 bleak 订阅通知；bleak **延迟导入**；可注入 backend |
| `home_care_band/fake_backend.py` | `FakeBleakClient`（无蓝牙单测用的假后端）+ 构造 0x2A37 / 0x2A5E / 0x2A19 字节包的辅助函数 |
| `home_care_band/fake_source.py` | `FakeBandSource`：按剧本产生读数的模拟手环 |
| `home_care_band/band_node.py` | rclpy 节点（包里唯一 import rclpy 的文件） |
| `launch/band.launch.py` | `ros2 launch home_care_band band.launch.py ...` |
| `test/` | pytest 纯逻辑单测 + `run_fake_band.py` 端到端脚本 |
| `README.md` | 本文件 |

## 依赖与安装

- ROS 2 Humble（Ubuntu 22.04，Python 3.10）：`rclpy`、`std_msgs`、`launch`、`launch_ros`
- 真机蓝牙：`pip install bleak`（**不是 ROS 包**，不要写进 `package.xml`；代码延迟导入，未安装时给出中文报错）。目标机上还需要蓝牙可用（BlueZ，`bluetoothctl` 能扫到手环）。
- 假数据源与单测不需要 bleak，也不需要蓝牙。

```bash
cd home_care_ws && colcon build --packages-select home_care_band && source install/setup.bash
```

## 运行

```bash
# 假数据源(无蓝牙): 1 Hz 发布, 设备编号 A01
ros2 run home_care_band band --ros-args -p source:=fake -p device_id:=A01 -p profile:=normal
ros2 launch home_care_band band.launch.py source:=fake device_id:=A01

# 真机: 先 pip install bleak, 再用蓝牙地址(MAC)启动
ros2 run home_care_band band --ros-args -p source:=bleak -p address:=XX:XX:XX:XX:XX:XX -p device_id:=A01

# 看话题
ros2 topic echo /home/bracelet/health
```

- `ros2 launch home_care_band band.launch.py` 不带参数也能起(默认 `source:=fake`)。launch 文件用 `OpaqueFunction` 在**执行时**才按配置值拼 `-p`：
  空值(如 `address` 默认空串)不传，节点用自己的同名默认值；其余每个参数固定两条 argv：`-p` 与 `name:=value`。
  9fe60a4 的旧写法把 `LaunchConfiguration` 直接写进 arguments，默认会拼出 `-p` `address:=`，rcl 解析参数覆盖规则时报
  `Couldn't parse parameter override rule: '-p address:='` 并退出(exit 1)——rcl 只认 `-p`/`--param` 后面紧跟一条 `name:=value`，空值不合法。

| 参数 | 默认 | 说明 |
|---|---|---|
| `source` | `fake` | `fake`（假数据源）/ `bleak`（真机） |
| `address` | 空 | `bleak` 时必填：手环蓝牙 MAC 地址 |
| `device_id` | `A01` | 只接受 `A01` / `A02`（后端只认这两个编号），非法直接退出 |
| `rate_hz` | `1.0` | 发布频率；**保持持续发布**，后端对 external 手环 10 s 没数据就按离线处理 |
| `stale_s` | `10.0` | 心率/血氧多久没更新算过期（与后端一致） |
| `profile` | `normal` | `fake` 用：剧本名 |

- 参数非法（source / device_id / 缺 address / 非数字）时节点抛 `ValueError` 并退出，日志里有中文原因。
- `fake` 模式还订阅 `/home/sim/band_command`（消息体 = 剧本名，与页面"手环模式"按钮同名），可以直接切剧本。
- 读不到数据或断连时节点发 `offline` 样本（`hr` / `spo2` = `null`），**不会停止发布**。

## 后端契约（`/api/bracelet/ingest`，strict：多余字段会被拒）

```json
{"device_id": "A01", "hr": 72, "spo2": 98, "battery": 85, "link_state": "online", "wearing": true}
```

- `hr` 0–300 或 `null`；`spo2` 0–100 或 `null`；**`battery` 必须是 0–100 的数字，不能为 `null`**；`link_state` `online` / `offline`；`wearing` true / false。
- 恰好这 6 个字段，**不带 `ts`**（`BandSample.ts` 只在本机使用）。`to_ingest_json()` 返回 dict，由发布方 `json.dumps`。
- 越界读数按 `null` 上报（不裁剪：裁剪会把 400 bpm 伪装成 300 并触发假告警）。
- **电量未知时上报 100**（`BATTERY_UNKNOWN`）：后端不接受 `null`，报 0 会误报"电量低"。代价是电量未知时不会提醒低电量。
- 低电量阈值（`battery < 10`）、异常判定都在后端，节点不做判断。

## GATT 说明（只支持 Bluetooth SIG 标准 GATT）

| 服务 | 特征 | 取什么 |
|---|---|---|
| Heart Rate `0x180D` | Heart Rate Measurement **`0x2A37`**（notify） | 心率 + 皮肤接触位（是否佩戴） |
| Pulse Oximeter `0x1822` | Pulse Oximetry Measurement **`0x2A5E`**（notify，连续测量） | SpO2 + 脉率 |
| Battery `0x180F` | Battery Level **`0x2A19`**（read + notify） | 电量 % |

UUID 统一写成 128 位字符串供 bleak 使用（如 `00002a37-0000-1000-8000-00805f9b34fb`），由 `expand_uuid(0x2A37)` 生成。

解析规则（按 SIG 规范，期望值见 `test_gatt.py`）：

- **0x2A37**：第 0 字节 flags。bit0 = 心率格式（0 → uint8 在第 1 字节；1 → uint16 小端在第 1–2 字节）；bit1–2 = 接触状态（`0b11` 支持且检测到 = 已佩戴；`0b10` 支持但未接触 = 未佩戴；`0b00` / `0b01` 不支持判断 → `wearing=None`）；bit3 = 其后有 Energy Expended（uint16）；bit4 = 其后有若干 RR 间期（uint16，1/1024 s）。Energy / RR 不用。
- **0x2A5E**（SIG Pulse Oximeter Service 1.0.1）：`SpO2PR-Normal` **紧跟 flags、强制存在，SpO2 与脉率恒为 2 字节 SFLOAT**（小端），**没有 float32 选项**；flags 只表示后面的可选字段是否存在（bit0 Fast、bit1 Slow、bit2 Measurement Status 16 位、bit3 Device and Sensor Status 24 位、bit4 Pulse Amplitude Index）。只取 SpO2 与脉率，其余忽略。
- **SFLOAT**（IEEE 11073-20601）：高 4 位有符号指数（基数 10）+ 低 12 位有符号尾数；特殊值只有 5 个：`0x07FF` NaN、`0x07FE` +INF、`0x0802` −INF、`0x0800` NRes、`0x0801` 保留 → `None`。负数是合法值，但对 SpO2 / 脉率没有物理意义，超出 SpO2 0–100、脉率 0–300 的一律按无数值（`None`）处理。
- **0x2A19**：uint8 百分比，超出 0–100 或长度不为 1 → `None`。
- 数据非法 / 长度不足时解析函数返回 `None`，通知回调只记日志不抛异常，不会崩溃节点。
- **注意：`0x2A5F` 是 Spot-check Measurement，属于 `0x1823` Spot-Check 服务，不是本适配器要的特征。**
- **很多消费级手环并不实现标准 PLX，甚至不开放标准心率 / 电量特征，需要厂商私有协议（加密、认证）；本适配器只支持标准 GATT。** 手环缺少某个标准特征时节点日志会说明，对应字段保持 `null`，后端显示"手环数据无效"。

## 合并规则（`SampleMerger`）

- `update(field, value, now)`：记录某字段最新值；`value=None` 表示"该字段当前无数值"（如 PLX 报 NaN），同样刷新时间戳。
- `sample(now)`：
  - 心率 / 血氧超过 `stale_s`（10 s）没更新 → `None`；
  - **电量超过 `battery_stale_s`（默认 1 h）没更新 → `None`**（单独一个更长的阈值：电量的 notify 通常只在变化时才发，按 10 s 判过期会让真低电量永远报不上去）；
  - `offline`：未连接；或**虽已连接但超过 `stale_s` 没有任何字段更新**（连接后先给 `stale_s` 宽限）。`offline` 样本的 `hr` / `spo2` 一律 `None`，`wearing` 回到默认值；电量保留最后读数。
- `link(connected, now)`：状态翻转时清掉上一次连接的心率 / 血氧 / 佩戴（回连后要等新数据）；电量保留。
- **`wearing`**：是"状态"而非"测量值"——取最后一次接触位并保持到下次更新或重连；HR 传感器不支持接触检测（或手环没有 HRM）时默认 `True`。
- PLX 的脉率同样写入 `hr`：只有血氧特征的手环（如指夹式血氧仪）也能给出心率。
- Merger 有锁：BLE 回调线程写、发布定时器读。

## BLE 运行模型（`ble_adapter.py`）

- bleak 是异步库，`rclpy.spin` 占着主线程 → `source.start()` 在守护线程里 `asyncio.run(run())`，`stop()` 能把它停掉。
- `run()`：连接 → 订阅三个特征（缺哪个就记日志跳过）→ **主动读一次电量**（电量只在变化时通知，不读要等到下次变化才有值）→ 每 `poll_s`（1 s）检查 `is_connected`、每 `battery_poll_s`（5 min）重读电量；断开后按 `retry_s`（2 s）起、指数退避到 `max_retry_s`（60 s）重连。所有异常在 `run()` 内兜住（记日志 + 标记离线），bleak 未安装时只报一次、不重试。
- `connect()` / `disconnect()` 提供一次性会话（不自动重连），单测用。

## 测试

```bash
cd laonainai && python3 -m pytest -q home_care_ws/src/home_care_band/test     # 不需要 ROS / bleak / 蓝牙
```

- `test_gatt.py`、`test_band_source.py`、`test_fake_backend.py`、`test_ble_adapter.py`（asyncio 驱动假后端）、`test_fake_source.py`。
- `test_band_launch.py`（10 例，不需要 ROS）：用桩 `launch` / `launch_ros` 和按配置值应答的假 context 加载 `band.launch.py`，检查 6 个参数的声明与默认值同节点一致、
  默认值下没有 `address:=`、`address:=AA:BB` 是紧跟 `-p` 的一条完整规则、每个 `-p` 后面都紧跟一条完整的 `name:=value`、import 的名字都是 Humble 导出的、
  桩 `LaunchConfiguration.perform` 对没声明的名字抛 `SubstitutionFailure`（同 Humble）。
  把 launch 文件换回 9fe60a4 的写法时 3 例变红（`['--ros-args', '-p', 'source:=fake', '-p', 'address:=', ...]`）。
- 端到端（**会清空业务数据**，需要后端在跑；假数据源 → merger → JSON → 标准库 HTTP POST）：
  `python3 home_care_ws/src/home_care_band/test/run_fake_band.py http://127.0.0.1:3000`

## 本机无法验证、需要真机再做的

1. **真机蓝牙**：本机没有蓝牙、没装 bleak。`ble_adapter.py` 按 bleak ≥ 0.19 的接口（`services` 属性、`start_notify(特征或UUID, 回调)`、回调 `(characteristic, bytearray)`、`is_connected`、`read_gatt_char`）编写，只做过静态自查 + 假后端单测。第一次上真机要看：能否连上、三个特征是否都订阅成功、回调是否按预期触发、断连后 `is_connected` 是否及时变 False。
2. **手环是否开放标准 GATT**：多数消费级手环不开放，要先确认手环型号实现了 0x180D / 0x1822 / 0x180F，否则需要私有协议适配（不在本包范围）。
3. **rclpy 节点与 launch 文件**：节点代码本机只做了语法检查（`py_compile` / `compileall`），没有实际运行；launch 文件有结构单测 `test_band_launch.py`（桩模块，未在 ROS 里运行）。目标机上 `ros2 launch home_care_band band.launch.py` 应直接起来，`ros2 run ... --ros-args -p address:=...` 同样可用。参数请写成小数（如 `rate_hz:=2.0`）。
4. 端到端脚本 `run_fake_band.py` 未在本机运行（本次任务要求不启动后端）。

## 隐私边界

消息与日志只出现设备编号 `A01` / `A02` 和读数，不出现姓名；端到端脚本同样只用设备编号。
