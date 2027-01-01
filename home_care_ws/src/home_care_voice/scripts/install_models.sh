#!/usr/bin/env bash
# 用途: 下载 home_care_voice 需要的 sherpa-onnx 小模型(唤醒词 / 流式中文 ASR / 中文 VITS TTS), 解压到 models/{asr,tts,kws}/。
#
#   bash install_models.sh                               # 默认三件: zh-14M 流式 ASR + vits-zh-hf-fanchen-C TTS + gigaspeech 唤醒词
#   bash install_models.sh --list                       # 只打印体积清单
#   bash install_models.sh --asr NAME --tts NAME --kws NAME [--max-mb 300] [--allow-unknown-size] [--dir DIR]
#
# 规则:
#   1. 每个资产先用 curl -sIL 取 Content-Length 查体积; 单个 > --max-mb(默认 300 MB) → 打印"超过预算, 停止"并退出非零;
#   2. 下载用 curl -fL --retry 3 -C -(断点续传), 失败即停, 已下载的部分文件保留, 修好网络重跑即可续传;
#   3. 解压成功后删除压缩包; models/ 已被 models/.gitignore 忽略, 不会入库。
#   4. 下载后运行节点: export HOME_CARE_VOICE_MODELS=<本目录>/models  (节点默认找 $HOME_CARE_VOICE_MODELS/{asr,tts,kws})
# 依赖: curl, tar, bzip2(apt install bzip2)。
# 下载地址: https://github.com/k2-fsa/sherpa-onnx/releases/download/<tag>/<asset>.tar.bz2
set -euo pipefail

# 清单: 类别|资产名|发布 tag|已知体积(MB, 2027-01-01 用 GitHub API 查得)|说明
ASSETS='
asr|sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23|asr-models|70.6|流式中文 ASR(默认, 节点 asr_source:=sherpa/mic 用)
asr|sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23-mobile|asr-models|51.8|流式中文 ASR, int8 量化(mobile 版)
asr|sherpa-onnx-streaming-zipformer-small-ctc-zh-2025-04-01|asr-models|83.1|流式中文 ASR(CTC; 本包包装未适配)
asr|sherpa-onnx-paraformer-zh-2023-03-28|asr-models|987.5|离线 paraformer(超过预算不用; 默认会被体积检查拦下)
tts|vits-zh-hf-fanchen-C|tts-models|113.8|中文 VITS TTS(默认)
tts|matcha-icefall-zh-baker|tts-models|72.0|中文 Matcha TTS(需另配声码器 vocos; 本包包装未适配)
tts|vits-zh-aishell3|tts-models|140.1|中文 VITS TTS(备选)
kws|sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01|kws-models|16.8|唤醒词(默认)
kws|sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01-mobile|kws-models|14.9|唤醒词(mobile 版)
kws|sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01|kws-models|31.1|唤醒词(wenetspeech 版)
'
DEFAULT_ASR="sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23"
DEFAULT_TTS="vits-zh-hf-fanchen-C"
DEFAULT_KWS="sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
MB=$((1024 * 1024))            # 清单里的 MB 是二进制(MiB), 与 GitHub API 的字节数 / 2^20 一致

usage() { sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; }

print_list() {
  printf '%s\n' "$ASSETS" | awk -F'|' 'NF {printf "  %-3s %-66s %-11s %6s MB  %s\n", $1, $2, $3, $4, $5}'
}

lookup() {   # $1 资产名 → 一行清单; 不在清单里返回 1
  local line
  line="$(printf '%s\n' "$ASSETS" | awk -F'|' -v n="$1" '$2 == n' | head -n1)"
  [[ -n "$line" ]] || return 1
  printf '%s\n' "$line"
}

content_length_mb() {   # $1 url → Content-Length(MB, 取最后一个响应头); 拿不到输出空串
  curl -fsIL --max-time 30 "$1" 2>/dev/null | tr -d '\r' \
    | awk 'tolower($1) == "content-length:" {v = $2} END {if (v == "") print ""; else printf "%d\n", v / '"$MB"'}'
}

fetch() {   # $1 类别 $2 tag $3 资产名 $4 清单体积
  local url="https://github.com/k2-fsa/sherpa-onnx/releases/download/$2/$3.tar.bz2"
  local dest="$MODELS_DIR/$1/$3" archive="$MODELS_DIR/$1/$3.tar.bz2" mb rc=0
  if [[ -d "$dest" ]]; then
    echo "[跳过] 已解压: $dest"
    return 0
  fi
  echo "[查体积] $url"
  mb="$(content_length_mb "$url" || true)"     # curl 失败 / 无 Content-Length → 空串, 下面统一按"拿不到体积"处理
  if [[ -z "$mb" ]]; then
    if ((ALLOW_UNKNOWN)); then
      echo "  拿不到 Content-Length(网络 / GitHub 不可达), 按未知体积继续"
    else
      echo "错误: 拿不到 Content-Length, 停止。确认能访问 github.com 后重试, 或加 --allow-unknown-size 放弃体积检查。"
      exit 1
    fi
  else
    echo "  体积 ${mb} MB(清单 ${4} MB), 预算 ${MAX_MB} MB"
    if ((mb > MAX_MB)); then
      echo "超过预算: ${mb} MB > ${MAX_MB} MB, 停止。确需下载请用 --max-mb 调大预算。"
      exit 1
    fi
  fi
  mkdir -p "$MODELS_DIR/$1"
  if [[ -f "$archive" ]]; then
    echo "  续传: 已下载 $(du -m "$archive" | cut -f1) MB"
  fi
  curl -fL --retry 3 -C - -o "$archive" "$url" || rc=$?
  if ((rc != 0)); then
    if ((rc == 33)); then     # 服务器不支持断点续传: 去掉部分文件重新下载
      rm -f "$archive"
      curl -fL --retry 3 -o "$archive" "$url" || { echo "下载失败(curl $?), 停止。"; exit 1; }
    else
      echo "下载失败(curl $rc), 停止。已下载部分保留在 $archive, 修复网络后重跑即可续传。"
      exit 1
    fi
  fi
  tar xjf "$archive" -C "$MODELS_DIR/$1"
  rm -f "$archive"
  echo "[完成] $dest"
}

MODELS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/models"
MAX_MB=300; ALLOW_UNKNOWN=0; LIST=0; ASR=""; TTS=""; KWS=""
while (($#)); do
  case "$1" in
    --list) LIST=1 ;;
    --max-mb) MAX_MB="${2:-}"; shift ;;
    --allow-unknown-size) ALLOW_UNKNOWN=1 ;;
    --asr) ASR="${2:-}"; shift ;;
    --tts) TTS="${2:-}"; shift ;;
    --kws) KWS="${2:-}"; shift ;;
    --dir) MODELS_DIR="${2:-}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1"; usage; exit 2 ;;
  esac
  shift
done
if ! [[ "$MAX_MB" =~ ^[0-9]+$ ]]; then echo "--max-mb 需要整数, 收到: '${MAX_MB}'"; exit 2; fi
if ((LIST)); then
  print_list
  exit 0
fi
for tool in curl tar bzip2; do
  command -v "$tool" >/dev/null || { echo "缺少 $tool(apt install $tool)"; exit 1; }
done
if [[ -z "$ASR$TTS$KWS" ]]; then ASR="$DEFAULT_ASR"; TTS="$DEFAULT_TTS"; KWS="$DEFAULT_KWS"; fi   # 三者都没指定 → 默认三件

echo "模型目录: $MODELS_DIR  预算: ${MAX_MB} MB"
for spec in "kws|$KWS" "asr|$ASR" "tts|$TTS"; do
  kind="${spec%%|*}"; name="${spec#*|}"
  [[ -n "$name" ]] || continue
  if ! line="$(lookup "$name")"; then
    echo "资产不在体积清单里: $name(用 --list 查看; 清单外资产体积未知, 不自动下载)"
    exit 2
  fi
  IFS='|' read -r cat asset tag known desc <<<"$line"   # 清单列序: 类别|资产名|tag|体积|说明
  [[ "$cat" == "$kind" ]] || { echo "$name 不是 $kind 类别(它是 $cat)"; exit 2; }
  fetch "$cat" "$tag" "$asset" "$known"
done
echo "完成。运行节点前: export HOME_CARE_VOICE_MODELS=\"$MODELS_DIR\""
du -sh "$MODELS_DIR" 2>/dev/null || true
