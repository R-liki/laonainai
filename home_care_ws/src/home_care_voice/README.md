# home_care_voice — 语音闭环(唤醒 / ASR / TTS / 回声防线，里程碑 M2)

ROS 2 Python 包(ament_python)。把后端的 `say` 事件变成声音，把老人的话变成 `/home/voice/in` 文本(由 `home_care_bridge`
原样 POST 到 `/api/voice`)。**一切 AI 能力都能降级**：没有模型、没有麦克风、没有扬声器时，用文本 / WAV 注入 + 假 ASR/TTS 跑通链路。

```
home_care_voice/
  package.xml  setup.py  setup.cfg  resource/home_care_voice
  home_care_voice/          纯逻辑(不依赖 ROS, 可单测) + 节点
    wav_utils.py             WAV 读写、16 kHz 单声道 PCM16、线性插值重采样(仅标准库 wave/array/struct，不用 audioop)
    echo_gate.py             半双工静音 + 看门狗 + 文本回声过滤(规则同后端 voice.ts)
    voice_loop.py            状态机 idle → listening → asr → emit(无 IO，引擎 / 时钟注入)
    asr.py                   AsrEngine 接口、SherpaOnnxAsr、FakeAsr、TextInjector、WaveFileSource、MicrophoneSource
    tts.py                   TtsEngine 接口、FakeTts、SherpaOnnxVitsTts、write_wav
    wake.py                  ButtonWake、SherpaOnnxKws、WakeQualityGate(唤醒质量门)
    voice_node.py            rclpy 节点(包内唯一 import rclpy 的文件)
  config/fixed_commands.txt 10 条固定指令(识别率评测用)
  scripts/install_models.sh 先查体积再下载(单个 > 300 MB 即停)，解压到 models/
  scripts/measure_voice_latency.py  10 句播报的 TTS 合成时延(无 ROS)
  scripts/eval_fixed_commands.py    01.wav…10.wav 的识别率(≥ 9/10 通过，无 ROS)
  launch/voice.launch.py
  test/                     pytest 纯逻辑单测(不需要 ROS / sherpa)
  models/                   下载的模型(已用 .gitignore 忽略，不入库)
```

## 1. 依赖与安装(目标机：Ubuntu 22.04 + ROS 2 Humble + Python 3.10)

| 依赖 | 用途 | 安装 |
|---|---|---|
| `rclpy`、`std_msgs` | 节点 | ROS 2 自带 |
| `sherpa-onnx` | 离线 ASR / TTS / 唤醒词(全部**延迟导入**，没装就降级) | `pip install sherpa-onnx`(不需要 `bleak`) |
| `numpy` | sherpa-onnx 的硬依赖 | 随 sherpa-onnx 安装 |
| `sounddevice`(可选) | 麦克风 / 扬声器 | `pip install sounddevice`，并 `apt install libportaudio2` |
| `alsa-utils`、`bzip2`、`curl`(可选) | `aplay` 播放 / 解压模型 / 下载 | `apt install alsa-utils bzip2 curl` |

- PyPI 上的 `sherpa-onnx` 2.0.4：`sherpa_onnx` 轮子 cp312 manylinux x86_64 为 4.9 MB(5,154,874 B；cp310 manylinux x86_64 为 5,154,475 B)，它还依赖 `sherpa-onnx-core==2.0.4`(核心二进制，体积未查)，`pip install` 会一起装。
- 本包的 sherpa-onnx 包装按 **tag v2.0.4 的源码**核对了 API(见 §7)，安装别的版本时以安装版本 API 为准。
- 代码兼容 Python 3.10(不用 `audioop`，不用 3.11+ 才有的特性)。

```bash
cd home_care_ws
colcon build --packages-select home_care_voice
source install/setup.bash
```

### 模型下载(先查体积，超预算即停)

```bash
bash home_care_ws/src/home_care_voice/scripts/install_models.sh --list      # 只看体积清单
bash home_care_ws/src/home_care_voice/scripts/install_models.sh             # 默认三件
export HOME_CARE_VOICE_MODELS=$HOME/laonainai/home_care_ws/src/home_care_voice/models
```

体积清单(2027-01-01 用 GitHub API / PyPI 查得；下载地址 `https://github.com/k2-fsa/sherpa-onnx/releases/download/<tag>/<asset>.tar.bz2`)：

| 类别 | 资产 | tag | 体积 | 说明 |
|---|---|---|---|---|
| 唤醒词 | `sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01` | kws-models | 16.8 MB(mobile 版 14.9 MB) | **默认** |
| 唤醒词 | `sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01` | kws-models | 31.1 MB | 备选 |
| 流式 ASR | `sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23` | asr-models | 70.6 MB(mobile int8 版 51.8 MB) | **默认** |
| 流式 ASR | `sherpa-onnx-streaming-zipformer-small-ctc-zh-2025-04-01` | asr-models | 83.1 MB | CTC，本包包装未适配 |
| 离线 ASR | `sherpa-onnx-paraformer-zh-2023-03-28` | asr-models | 987.5 MB | **超过预算不用**；脚本默认 300 MB 预算会拦下它 |
| TTS | `vits-zh-hf-fanchen-C` | tts-models | 113.8 MB | **默认** |
| TTS | `matcha-icefall-zh-baker` | tts-models | 72.0 MB | 需另配声码器 vocos，本包包装未适配 |
| TTS | `vits-zh-aishell3` | tts-models | 140.1 MB | 备选 |

脚本规则：`curl -sIL` 取 `Content-Length` → 单个 > `--max-mb`(默认 300)打印"超过预算，停止"并退出非零；下载 `curl -fL --retry 3 -C -`，失败即停且保留部分文件以便续传；解压到 `models/{asr,tts,kws}/<资产名>/`。脚本已在 2027-01-01 对 paraformer 资产做过一次真实 HEAD 检查：Content-Length 987 MB > 300 MB，立即停止、没有下载。

## 2. 三档运行方式

模型目录默认取 `$HOME_CARE_VOICE_MODELS/{asr,tts,kws}`(也可用参数直接指定目录)。

| 档 | 命令 | 输入 | 输出 |
|---|---|---|---|
| A 无模型(联调 / CI) | `ros2 run home_care_voice voice` | 文本 / WAV 注入，**假 TTS**(按字数生成低幅正弦) | `/home/voice/in` |
| B 只有 ASR 模型 | `... -p asr_model:=<...>/asr` | WAV 注入 → sherpa 识别 | `/home/voice/in` |
| C 完整 | `... -p asr_source:=sherpa -p asr_model:=... -p tts_engine:=sherpa -p tts_model:=... -p wake:=kws -p kws_model:=...` | 麦克风 + 唤醒词 + sherpa | 声音 + `/home/voice/in` |

等价的 launch 写法：`ros2 launch home_care_voice voice.launch.py asr_source:=sherpa tts_engine:=sherpa wake:=kws`。

无模型档的手工联调(全部是 std_msgs)：

```bash
ros2 topic pub --once /home/voice/text  std_msgs/msg/String 'data: "帮我拿遥控器"'          # 文本注入 → /home/voice/in
ros2 topic pub --once /home/voice/say   std_msgs/msg/String 'data: "{\"text\": \"好的\", \"priority\": \"normal\"}'   # 假 TTS
ros2 topic pub --once /home/voice/wake  std_msgs/msg/Empty                                  # 按键唤醒(wake:=none 时忽略)
ros2 topic pub --once /home/voice/wav   std_msgs/msg/String 'data: "/abs/path/01.wav"'      # WAV 注入 → ASR
ros2 topic echo /home/voice/state /home/voice/asr /home/voice/timing
```

## 3. 话题与参数

### 话题

| 话题 | 类型 | 方向 | 内容 |
|---|---|---|---|
| `/home/voice/say` | String | 订阅 | 后端 `say` 事件 payload JSON：`{"text", "priority": "normal"\|"urgent", "repeat"?}`(bridge 转发；纯文本也接受)→ TTS |
| `/home/voice/wake` | Empty | 订阅 | 按键 / 网页按钮唤醒(`wake:=none` 时忽略) |
| `/home/voice/text` | String | 订阅 | 文本注入(纯文本)：绕过 ASR，仍走回声过滤 |
| `/home/voice/wav` | String | 订阅 | WAV 文件绝对路径 → 重采样到 16 kHz → ASR |
| `/home/voice/wake_result` | String | 订阅 | JSON `{"hit": true\|false}` 记一次唤醒尝试，`{"false_wake": true}` 记一次误唤醒 |
| `/home/voice/in` | String | 发布 | **纯文本**(不是 JSON)；bridge 原样 POST 到 `/api/voice {text}` |
| `/home/voice/asr` | String | 发布 | JSON：`{text, source, audio_ms, ms, reason, result, emit}` |
| `/home/voice/state` | String | 发布 | JSON：状态 / `muted` / `mute_reason` / `fallback` / `fallback_reason` / `wake_mode` / 唤醒统计 / 看门狗触发次数 |
| `/home/voice/timing` | String | 发布 | JSON：`{"chars", "synth_ms", "say_to_audio_ms"}` + `audio_ms`、`playback`、`interrupted`、`text` |

### 参数

| 参数 | 默认 | 说明 |
|---|---|---|
| `asr_source` | `none` | `none` / `text`：只接受注入；`wav`：WAV 注入；`mic` / `sherpa`：打开麦克风(`sherpa` 表示按完整档运行，引擎缺失时同样降级) |
| `tts_engine` | `fake` | `fake`：按时长生成正弦；`sherpa`：`tts_model` 下的 VITS(失败自动回退假 TTS)；`none`：不播报 |
| `wake` | `none` | `none`：不接受唤醒；`button`：按键 / 网页按钮；`kws`：唤醒词(不可用自动回退 `button`) |
| `asr_model` / `tts_model` / `kws_model` | `$HOME_CARE_VOICE_MODELS/{asr,tts,kws}` | 模型目录；可以是只含一个模型子目录的父目录 |
| `kws_keywords` | `""` | 自定义关键词表(每行"拼音音素 空格分隔 @关键词")；空 = 用模型自带的 `keywords.txt` |
| `kws_threshold` | 0.25 | 关键词触发阈值，越大越难触发 |
| `num_threads` | 2 | ASR / TTS / 唤醒词的 CPU 线程数 |
| `max_audio_bytes` | 256000 | 一次聆听最多收多少 PCM16(256000 = 8 s)，收满立即识别 |
| `max_listen_ms` | 8000 | 聆听最长时限 |
| `end_silence_ms` | 1500 | 说过话之后连续静音多久算说完(提前结束聆听)；0 = 关闭，一律等满 `max_listen_ms` |
| `vad_rms` | 400 | 能量 VAD 阈值(RMS，满量程 32768)，以实测麦克风为准 |
| `tail_mute_ms` | 300 | 播报结束后的尾静音 |
| `api_base` | `""` | 可选直连后端(仅用于没有 bridge 时)：设置后节点自己 POST `/api/voice`，**不再发布** `/home/voice/in`，不要再同时跑 bridge 转发 |
| `tts_sid` / `tts_speed` | 0 / 1.0 | 说话人编号 / 语速(多说话人模型) |
| `audio_out` | `auto` | `auto` / `none` / `sounddevice` / `aplay`；都没有时按 `none`(不发声，静音窗口仍按时长模拟) |
| `mic_device` / `speaker_device` / `aplay_device` | -1 / -1 / `""` | 设备编号(-1 = 系统默认) |
| `wake_min_success_rate` / `wake_max_false_per_hour` / `wake_window` | 0.9 / 1.0 / 10 | 唤醒质量门阈值 |
| `auto_false_wake` | false | 唤醒后 ASR 什么都没听到时自动记一次误唤醒(默认关，避免正常"只唤醒不说话"被误记) |

密钥只从环境变量 `HOME_CARE_API_TOKEN` 读取(与 bridge 相同)，代码里没有任何硬编码密钥。

## 4. 关键设计

### 状态机(`voice_loop.py`，纯逻辑)

```
idle ──on_wake──▶ listening ──(端点 / 最长 8 s / 达到最大字节数)──▶ asr ──(文本非空且非回声)──▶ emit → /home/voice/in
 ▲                    │                                                  │
 └────────────────────┴──────────── (空结果 / 失败 / 没有 ASR) ─────────┘
```

- `on_audio`：只有 `listening` 状态收音；TTS 播报中与尾静音期间的音频直接丢弃，**不进 ASR**。
- 端点：听到过有声之后连续 `end_silence_ms` 静音即结束聆听，不必等满 8 s；超时且有音频 → 照样识别；超时且一个字节都没收到 → 不浪费一次识别。
- `on_text`：文本注入不需要唤醒，绕过 ASR，但与识别结果走同一条"回声过滤 → 发布"路径。
- `on_wav`：整句音频直接识别(等价于"唤醒 + 一整段音频 + 结束")，不绕过静音和回声过滤。
- ASR 异常被捕获并记录(`state` 里的 `error` / `stats.asr_failures`)，循环回 idle 继续工作。

### 静音 / 看门狗 / 回声(`echo_gate.py`)

| 机制 | 规则 |
|---|---|
| 半双工 | `on_say_start` → `is_muted` 为 True；`on_say_end` 后 `tail_mute_ms`(默认 300 ms)内仍为 True |
| 看门狗 | `max_speak_ms = min(60000, 3000 + 350 × 字数)`；TTS 没有回报结束就自动解除静音。**不会因为 TTS 崩溃 / 播放器卡死而永久静音**(触发次数记在 `state.watchdog_fired`) |
| 迟到的结束回报 | 看门狗解除后 TTS 才报告"播完"，仍然开始一段尾静音(声音确实刚结束) |
| 文本回声 | 与后端 `src/server/core/voice.ts` 的 `isEcho` / `normalize` 同一规则：规范化(去空白和标点)后长度 ≥ 6、仍在那句播报的回声窗口内(8 s 起、每字加 250 ms、上限 20 s，长句播完之前都算)、且是最近播报文本(规范化后)的子串 → 丢弃；保留最近 5 句 |

节点里 KWS 和 ASR 一起静音：播报期间麦克风音频既不进 ASR 也不喂唤醒词，否则机器人会把自己的话当唤醒词。

**播报内容不在节点侧二次过滤**：播报文本来自后端，后端已有"播报文案不会被解析成关键意图"的单测
(`tests/engine.test.ts`："机器人自己的任何播报被麦克风收回都不改变状态"、"所有播报都不会被解析成关键指令(回声防线)")。

### 降级路径(任何一步失败都不会让节点起不来)

```
sherpa_onnx 没装 / 模型目录不对 → 没有 ASR 引擎 ─┐
麦克风不可用(sounddevice 没装 / 没设备)        ─┼─▶ fallback="injection"：只接受文本 / WAV 注入
asr_source=none / text / wav                   ─┘   (fallback_reason 写明全部原因，/home/voice/state 可见)
TTS 引擎不可用 → 假 TTS(链路照通，只是不发声)
唤醒词引擎不可用 → 按键 / 网页按钮唤醒(wake_mode="button")
```

### 唤醒质量门(`wake.py`，纯逻辑)

`WakeQualityGate(min_success_rate=0.9, max_false_per_hour=1.0, window=10)`，`mode` 初始为 `"kws"`：

- 命中率：最近 10 次尝试的命中率 < 90% → 降级；**窗口未满不判定**；
- 误唤醒：最近 1 小时内误唤醒次数 > 1.0(即 ≥ 2 次)→ 降级；
- 降级是**永久**的(`mode="button"`，直到节点重启或 `reset()`)，之后再来多少次命中也不恢复。

阈值是初始值，**唤醒词 10 次实测记录：待测**(做法见 §6)。

## 5. 脚本

| 脚本 | 作用 | 退出码 |
|---|---|---|
| `scripts/install_models.sh` | 下载小模型(§1) | 0 成功 / 1 体积超预算、下载失败 / 2 参数错误 |
| `scripts/measure_voice_latency.py [--tts-model DIR] [--out DIR]` | 有模型：对 10 句后端真实播报逐句合成，记 `synth_ms`、写 `01.wav…10.wav` 和 `latency.json`(首句含预热单独记)；没模型打印"待测" | 0 / 2 待测 |
| `scripts/eval_fixed_commands.py --wav-dir DIR [--asr-model DIR] [--report F]` | 用 `01.wav…10.wav` 跑 ASR，与 `config/fixed_commands.txt` 逐条比对(规范化后逐字相等)，输出 ≥ 9/10 判定；没模型 / 没录音打印"待测" | 0 通过 / 1 未通过 / 2 待测 |

`say → 出声 ≤ 2 s` 包含播放启动那一段，脚本只量合成；出声时延要在机器人上看 `/home/voice/timing` 的 `say_to_audio_ms`。

## 6. 本机未实测项(均待测)与验证命令

本机没有 ROS 2、没装 sherpa-onnx、没有麦克风和扬声器，下面三项**都没有实测**：

| 项目 | 判定 | 怎么测 |
|---|---|---|
| 固定指令识别率 | ≥ 9/10 | 安静环境按 `config/fixed_commands.txt` 顺序录 10 条(单声道，每条 2–4 s)，命名 `01.wav…10.wav`；`python3 home_care_ws/src/home_care_voice/scripts/eval_fixed_commands.py --wav-dir <目录>` |
| 唤醒词 10 次 | 命中率 ≥ 90%，误唤醒 ≤ 1 次/小时 | 节点以 `wake:=kws` 运行后说 10 次唤醒词：每次看 `/home/voice/state` 是否进入 `listening`，并回填 `ros2 topic pub --once /home/voice/wake_result std_msgs/msg/String 'data: "{\"hit\": true}"'`(未唤醒发 `false`)；连跑 1 小时不开口，看是否自己进入 `listening`(误唤醒发 `{"false_wake": true}`) |
| say → 出声 | ≤ 2 s | `ros2 topic echo /home/voice/timing`，看 10 次 `say` 的 `say_to_audio_ms`(机器人要有扬声器)；合成部分可用 `scripts/measure_voice_latency.py` 先看 |

集成：`home_care_bridge` 运行时，`/home/voice/in` 的文本会被原样 POST 到 `/api/voice`，后端回包里的 `say` 事件经 `/home/voice/say` 播放。

## 7. sherpa-onnx API 核对记录(2027-01-01，k2-fsa/sherpa-onnx tag v2.0.4)

只读了源码，没有安装运行。**v2.0.4 和 master 的 `sherpa-onnx/python/sherpa_onnx/` 里没有 `offline_tts.py`**(该目录只有 `__init__.py / cli.py / display.py / keyword_spotter.py / offline_recognizer.py / online_recognizer.py / utils.py`)，TTS 类由 C 扩展直接导出，所以 TTS 改为核对绑定源码和官方示例：

| 文件 | 核对到的签名(本包用到的) |
|---|---|
| `python/sherpa_onnx/online_recognizer.py` | `OnlineRecognizer.from_transducer(tokens, encoder, decoder, joiner, num_threads=2, sample_rate=16000, feature_dim=80, …, decoding_method="greedy_search", …, provider="cpu", …)`；`create_stream()`、`is_ready(s)`、`decode_stream(s)`、`get_result(s) -> str`、`reset(s)` |
| `python/sherpa_onnx/offline_recognizer.py` | `OfflineRecognizer.from_transducer(encoder, decoder, joiner, tokens, num_threads=1, …)`、`from_paraformer(paraformer, tokens, num_threads=1, …)`；`create_stream()`、`decode_stream(s)`，结果取 `stream.result.text` |
| `python/sherpa_onnx/keyword_spotter.py` | `KeywordSpotter(tokens, encoder, decoder, joiner, keywords_file, num_threads=2, sample_rate=16000, feature_dim=80, max_active_paths=4, keywords_score=1.0, keywords_threshold=0.25, num_trailing_blanks=1, provider="cpu", device=0)`；`create_stream()`、`is_ready`、`decode_stream`、`get_result(s) -> str`、`reset_stream(s)` |
| `python/csrc/online-stream.cc`、`offline-stream.cc` | `stream.accept_waveform(sample_rate, waveform)`：一维 float，必须归一化到 [-1, 1](`int16 / 32768`)；`input_finished()` |
| `python/csrc/offline-tts-vits-model-config.cc` | `OfflineTtsVitsModelConfig(model, lexicon="", tokens, data_dir="", dict_dir="", noise_scale=0.667, noise_scale_w=0.8, length_scale=1.0)`，`model` / `tokens` **必填**；`data_dir` 自 v2.0.0 起弃用 |
| `python/csrc/offline-tts-model-config.cc` | `OfflineTtsModelConfig(vits=, matcha=, …, num_threads=1, debug=False, provider="cpu")` |
| `python/csrc/offline-tts.cc` | `OfflineTtsConfig(model, rule_fsts="", rule_fars="", max_num_sentences=1, silence_scale=0.2)` 与 `.validate()`；`OfflineTts(config)`，只读属性 `sample_rate` / `num_speakers` / `lang`；`generate(text, sid=0, speed=1.0, callback=None) -> GeneratedAudio(.samples 浮点, .sample_rate)` |
| `python-api-examples/offline-tts.py` | 上述配置的组合用法(`rule_fsts` 逗号拼接、`phone.fst, date.fst, number.fst` 的顺序) |

包装层对版本差异的处理：`lexicon` / `dict_dir` 是可选项，安装版本不认识就去掉重试；`generate` 不接受关键字时退回位置参数；流式模型加载失败时退回离线 transducer。拿不准的地方代码里都注明"以安装版本 API 为准"。

**没能核对 / 没验证的**：各模型压缩包里的实际文件名(包装按 `*.onnx` / `tokens.txt` / `lexicon.txt` / `dict/` / `rule.fst` 自动识别，以实际解压结果为准)、`sherpa-onnx-core` 的体积、sounddevice 在目标机上的行为、真实识别率 / 唤醒率 / 时延。

## 8. 本机已验证

- `python3 -m pytest -q home_care_ws/src/home_care_voice/test`：62 个纯逻辑单测全绿(不需要 ROS / sherpa，不 sleep)。
- `python3 -m compileall -q home_care_ws/src/home_care_voice` 无语法错误；全部 `.py` 通过 Python 3.10 语法检查。
- `bash -n scripts/install_models.sh` 通过；`--list`、未知资产、`--max-mb` 非整数、paraformer 超预算(真实 HEAD 请求)四条路径按预期退出。
- 两个无 ROS 脚本在没模型时正确打印"待测"。
- `rclpy` 不可用，`voice_node.py` 只用桩模块(临时，不入库)做过冒烟测试：注入 + 假 TTS + 回声、麦克风失败降级、sherpa 缺失降级、`api_base` 直连失败只记日志、紧急播报优先。**没有在真实 ROS 2 里跑过。**
