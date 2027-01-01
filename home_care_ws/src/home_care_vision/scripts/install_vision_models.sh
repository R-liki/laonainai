#!/usr/bin/env bash
# 用途: 列出 / 下载 home_care_vision 可选的 YOLO 权重(官方 ultralytics 发布的预训练模型; 遥控器 / 水杯 / 手帕纸 自训小模型尚未训练)。
#
#   bash install_vision_models.sh                      # 默认 dry-run: 只打印将要做什么, 不下载
#   bash install_vision_models.sh --list              # 只打印清单(资产名 / 体积 / 官方地址 / 说明), 不联网
#   bash install_vision_models.sh --download yolov8n.pt [--dir DIR] [--max-mb 300] [--allow-unknown-size]
#   bash install_vision_models.sh --dry-run --download yolov8n.pt    # 即使给了 --download, 带 --dry-run 仍只打印
#
# 规则:
#   1. 清单体积是 2027-01-01 对官方 release 资产发 HEAD 请求取 Content-Length 核对得到的(单位 MiB); 下载前会再查一次实际体积;
#   2. 单个资产超过 --max-mb(默认 300 MB)、或拿不到体积(且没加 --allow-unknown-size) → 拒绝下载, 只打印官方地址;
#   3. 下载用 curl -fL --retry 3 -C -(断点续传), 失败即停; 文件下到 models/, 该目录被 models/.gitignore 忽略, 不入库;
#   4. 本脚本不执行 pip install: ultralytics(会带上 torch)请到目标机自己装; 本仓库不附带任何权重。
# 依赖: curl。官方地址前缀: https://github.com/ultralytics/assets/releases/download/<tag>/
set -euo pipefail

BASE_URL="https://github.com/ultralytics/assets/releases/download/v8.3.0"   # 官方权重发布页(ultralytics/assets 仓库的 release)
# 清单: 资产名|体积(MiB, HEAD 核对; 查不到写"体积待测")|说明
ASSETS='
yolov8n.pt|6.25|YOLOv8 n 级, COCO 80 类预训练(含 person / cup / remote; 没有手帕纸) - 节点 yolo_weights 的默认值
yolo11n.pt|5.35|YOLO11 n 级, COCO 80 类预训练(同上; 需要较新的 ultralytics)
yolov8s.pt|21.54|YOLOv8 s 级, CPU 推理更慢, 仅备选
yolo11s.pt|18.42|YOLO11 s 级, CPU 推理更慢, 仅备选
yolov8m.pt|49.72|YOLOv8 m 级, CPU 推理明显更慢, 不建议在家用机器人上用
home_items_n.pt|体积待测|遥控器 / 水杯 / 手帕纸 自训小模型 - 尚未训练(项目计划 M4 后续), 没有下载地址, 不可下载
'
MB=$((1024 * 1024))            # 清单里的单位是二进制 MiB, 与字节数 / 2^20 一致
MAX_MB=300; ALLOW_UNKNOWN=0; LIST=0; DRY_RUN=1; WANT_DOWNLOAD=0; NAME=""
MODELS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/models"

usage() { sed -n '2,12p' "$0" | sed 's/^# \{0,1\}//'; }

print_list() {   # 清单列序: 资产名|体积|说明
  printf '%s\n' "$ASSETS" | awk -F'|' -v base="$BASE_URL" 'NF {
    if ($3 ~ /没有下载地址/) url="(无)"; else url = base "/" $1;
    unit = ($2 ~ /^[0-9.]+$/) ? " MiB" : "   ";
    printf "  %-16s %-8s%s %s\n              %s\n", $1, $2, unit, url, $3 }'
}

lookup() {   # $1 资产名 → 一行清单; 不在清单里返回 1
  local line
  line="$(printf '%s\n' "$ASSETS" | awk -F'|' -v n="$1" '$1 == n' | head -n1)"
  [[ -n "$line" ]] || return 1
  printf '%s\n' "$line"
}

content_length_mb() {   # $1 url → Content-Length(MiB, 取最后一个响应头); 拿不到输出空串
  curl -fsIL --max-time 30 "$1" 2>/dev/null | tr -d '\r' \
    | awk 'tolower($1) == "content-length:" {v = $2} END {if (v == "") print ""; else printf "%d\n", v / '"$MB"'}'
}

while (($#)); do
  case "$1" in
    --list) LIST=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --download) WANT_DOWNLOAD=1; NAME="${2:-}"; if (($# >= 2)); then shift; fi ;;
    --max-mb) MAX_MB="${2:-}"; if (($# >= 2)); then shift; fi ;;
    --allow-unknown-size) ALLOW_UNKNOWN=1 ;;
    --dir) MODELS_DIR="${2:-}"; if (($# >= 2)); then shift; fi ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1"; usage; exit 2 ;;
  esac
  shift
done
if ! [[ "$MAX_MB" =~ ^[0-9]+$ ]]; then echo "--max-mb 需要整数, 收到: '${MAX_MB}'"; exit 2; fi
if ((LIST)); then
  echo "可选权重(官方地址前缀 ${BASE_URL}; 体积为 2027-01-01 HEAD 核对值, 单位 MiB):"
  print_list
  exit 0
fi
if ((WANT_DOWNLOAD)) && [[ -z "$NAME" ]]; then
  echo "--download 需要资产名(用 --list 查看)"; exit 2
fi
if [[ -z "$NAME" ]]; then
  echo "[dry-run] 未指定 --download, 默认只打印、不下载。清单如下(--list 同样输出):"
  print_list
  echo "要下载某个资产: bash $(basename "$0") --download <资产名>(加 --dry-run 仍只打印)。"
  exit 0
fi
if ! line="$(lookup "$NAME")"; then
  echo "资产不在清单里: $NAME(用 --list 查看; 清单外资产体积未知, 不自动下载)"
  exit 2
fi
IFS='|' read -r _asset size desc <<<"$line"   # 清单列序: 资产名|体积|说明
url="${BASE_URL}/${NAME}"
if [[ "$size" == "体积待测" || "$desc" == *"没有下载地址"* ]]; then
  echo "不能下载 $NAME: $desc"
  exit 2
fi
if ((DRY_RUN)); then
  echo "[dry-run] 将下载: $url"
  echo "          清单体积 ${size} MiB, 预算 ${MAX_MB} MB → 存到 ${MODELS_DIR}/${NAME}(去掉 --dry-run 才真的下载; 下载前会再查一次实际体积)"
  echo "          $desc"
  exit 0
fi
command -v curl >/dev/null || { echo "缺少 curl(apt install curl)"; exit 1; }
dest="${MODELS_DIR}/${NAME}"
if [[ -f "$dest" ]]; then
  echo "[跳过] 已存在: $dest($(du -m "$dest" | cut -f1) MiB); 要重新下载请先删除它"
  exit 0
fi
echo "[查体积] $url"
actual="$(content_length_mb "$url" || true)"   # curl 失败 / 无 Content-Length → 空串, 下面统一按"拿不到体积"处理
if [[ -z "$actual" ]]; then
  if ((ALLOW_UNKNOWN)); then
    echo "  拿不到 Content-Length(网络 / GitHub 不可达), 按未知体积继续"
  else
    echo "错误: 拿不到 Content-Length, 停止。确认能访问 github.com 后重试, 或加 --allow-unknown-size 放弃体积检查。"
    echo "也可以手动下载: $url"
    exit 1
  fi
else
  echo "  体积 ${actual} MiB(清单 ${size} MiB), 预算 ${MAX_MB} MB"
  if ((actual > MAX_MB)); then
    echo "超过预算: ${actual} MB > ${MAX_MB} MB, 拒绝下载。只给地址: $url"
    exit 1
  fi
fi
mkdir -p "$MODELS_DIR"
curl -fL --retry 3 -C - -o "$dest" "$url" || { echo "下载失败(curl $?), 已下载部分保留在 $dest, 修复网络后重跑可续传。"; exit 1; }
if [[ -n "$actual" ]] && (( $(du -m "$dest" | cut -f1) < actual )); then
  echo "警告: 文件只有 $(du -m "$dest" | cut -f1) MiB, 小于 Content-Length ${actual} MiB, 可能不完整: $dest"
  exit 1
fi
echo "[完成] $dest($(du -m "$dest" | cut -f1) MiB)。运行节点: -p yolo_weights:=${dest}(还需目标机 pip install ultralytics)"
