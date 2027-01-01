#!/usr/bin/env bash
# 完整打包: git bundle(全部历史与分支, 可直接 clone 还原) + 源码 tar.gz(只含 git 跟踪的文件) + SHA256 + 还原说明。
#   bash tools/package_release.sh                 # → dist/laonainai_<日期>_<短哈名>.{bundle,_src.tar.gz,SHA256SUMS,README.md}
# 用于"能上传就上传, 不能上传就完整打包"的后一种情况: 拿到 .bundle 的人 `git clone <bundle> laonainai` 即得完整仓库(含 main 与 agent/m2-m7)。
# 源码包不含 node_modules / .next / 数据库目录 / 日志 / .secrets / .env(这些本来就不入库); 不需要网络。
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "工作区有未提交改动: 先提交(或还原)再打包, 否则 bundle 里的代码与工作树不一致。" >&2
  exit 1
fi
UNTRACKED="$(git ls-files --others --exclude-standard | wc -l)"
if [ "$UNTRACKED" -gt 0 ]; then echo "提示: 有 $UNTRACKED 个未跟踪文件不会进包(如需收录请先 git add + commit):" >&2; git ls-files --others --exclude-standard | head -20 >&2; fi
SHA="$(git rev-parse --short HEAD)"; FULL="$(git rev-parse HEAD)"; DATE="$(date +%Y%m%d)"
NAME="laonainai_${DATE}_${SHA}"; OUT="$ROOT/dist"
mkdir -p "$OUT"
# main 可能只是远端跟踪分支(比如从克隆出来的工作区里打包, 没有本地 main): 本地有就用本地, 没有就用 origin/main, 都没有记 '?'
if git show-ref --verify -q refs/heads/main; then MAIN_REF=refs/heads/main
elif git show-ref --verify -q refs/remotes/origin/main; then MAIN_REF=refs/remotes/origin/main
else MAIN_REF=""; fi
echo "[1/4] git bundle(全部引用)"
if [ -n "$MAIN_REF" ] && [ "$MAIN_REF" != refs/heads/main ]; then
  # git clone <bundle> 只认 bundle 里的 refs/heads/*: 没有本地 main 时, 在一个临时 bare 镜像里(--shared: 对象走 alternates, 不复制)补上 refs/heads/main 再打包, 不动本仓库
  MIRROR_DIR="$(mktemp -d)"; MIRROR="$MIRROR_DIR/mirror.git"; trap 'rm -rf "$MIRROR_DIR"' EXIT
  git clone -q --bare --shared "$ROOT" "$MIRROR"
  git -C "$MIRROR" update-ref refs/heads/main "$(git rev-parse "$MAIN_REF")"
  git -C "$MIRROR" bundle create "$OUT/$NAME.bundle" --all
else
  git bundle create "$OUT/$NAME.bundle" --all
fi
git bundle verify "$OUT/$NAME.bundle" >/dev/null && echo "      bundle 自检通过"
# 还原说明承诺"含 main": bundle 里必须有 refs/heads/main(否则 git clone 后 main 根本不可见)
if [ -n "$MAIN_REF" ] && ! git bundle list-heads "$OUT/$NAME.bundle" | grep -q "refs/heads/main$"; then echo "bundle 里没有 refs/heads/main, 还原后拿不到 main" >&2; exit 1; fi
echo "[2/4] 源码 tar.gz(git archive HEAD)"
git archive --format=tar --prefix="$NAME/" HEAD | gzip -9 > "$OUT/${NAME}_src.tar.gz"
echo "[3/4] SHA256"
( cd "$OUT" && sha256sum "$NAME.bundle" "${NAME}_src.tar.gz" > "$NAME.SHA256SUMS" && sha256sum -c "$NAME.SHA256SUMS" )
echo "[4/4] 还原说明"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"; COMMITS="$(git rev-list --count HEAD)"; FILES="$(git ls-files | wc -l)"
MAIN="$([ -n "$MAIN_REF" ] && git rev-parse --short "$MAIN_REF" || echo '?')"; AHEAD="$([ -n "$MAIN_REF" ] && git rev-list --count "$MAIN_REF..HEAD" || echo '?')"
cat > "$OUT/$NAME.README.md" <<EOT
# 颐护智伴(laonainai) 完整包 · $DATE

- HEAD: $FULL(分支 $BRANCH; 共 $COMMITS 个提交, $FILES 个跟踪文件)
- \`$NAME.bundle\`: 完整 git 仓库(所有分支与历史)。还原:
  \`git clone $NAME.bundle laonainai && cd laonainai && git checkout $BRANCH\`
  (先 \`git bundle list-heads\` 可看分支; main 在 $MAIN, 本轮工作在 $BRANCH, 领先 main $AHEAD 个提交;
  还原后 $BRANCH 是当前分支, main 是 origin/main, \`git checkout main\` 即可切到)
- 分支 $BRANCH 领先 main 的提交(从新到旧):
EOT
if [ -n "$MAIN_REF" ]; then git log --oneline --format='- %h %s' "$MAIN_REF..HEAD" >> "$OUT/$NAME.README.md"; else echo "- (本仓库里找不到 main, 略)" >> "$OUT/$NAME.README.md"; fi
cat >> "$OUT/$NAME.README.md" <<EOT
- \`${NAME}_src.tar.gz\`: HEAD 的源码快照(不含 node_modules / .next / 数据库 / 日志 / .env / .secrets), 解压即读。
- \`$NAME.SHA256SUMS\`: 两个文件的 SHA-256(\`sha256sum -c\` 校验)。

## 还原后的启动(本机: Ubuntu 22.04 + apt ROS 2 Humble + Gazebo Classic 11)
\`\`\`bash
cd laonainai && cp .env.example .env      # DATABASE_URL 默认与 scripts/start_db.mjs 一致; 角色令牌 / 身份密钥按需填
npm ci && npm run build                 # 需要联网下载依赖(含 embedded-postgres 的二进制, 约 100 MB)
source scripts/env.sh
(cd home_care_ws && colcon build --symlink-install)
bash scripts/start_all.sh               # 数据库 → 后端 → headless Gazebo → external 模式; FULL=true 再带手环假数据源与语音注入
\`\`\`
没有 ROS 的机器: \`npm install && npm run build && node scripts/start_db.mjs\`(另开终端) \`DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/app_db npx next start\`,
再开 http://127.0.0.1:3000/family 。口令与角色见 docs/privacy.md。

## 校验(全部为命令行可复现; 证据见 docs/evidence/)
\`\`\`bash
npx tsc --noEmit && npm run lint && npm run build
npx vitest run                                             # 引擎 / 随机压力 / 回声审计 / LLM 单测(不需要服务)
HOME_CARE_URL=http://127.0.0.1:3000 npx vitest run           # 加 HTTP(会清空数据)
python3 -m pytest -q home_care_ws/src/*/test               # ROS 包纯逻辑单测(不需要 ROS)
python3 tools/smoke_home_core.py --rounds 10
python3 tools/emergency_scenarios.py --out docs/evidence/emergency_scenarios.txt
\`\`\`
哪些测过、哪些"待测"(真实 LLM、真麦克风、真手环、Gazebo 三幕 20 次连跑)见 docs/metrics.md 与 docs/交付报告_*.md。
挑战杯材料: docs/competition/(项目申报书填写稿 .docx、答辩 PPT .pptx、示意图 .png); 文中所有数字都来自 docs/evidence/ 的实测记录。

## 如何上传到 GitHub(本轮在无凭据的环境里打包, 未能 push)
\`cd laonainai && git remote add origin https://github.com/R-liki/laonainai.git && git push origin agent/m2-m7\`
(不要 push main 以外的主分支; 合并进 main 请在本地审阅后 \`git merge --no-ff agent/m2-m7\` 再 push。仓库保持私有, 不要公开。)
EOT
( cd "$OUT" && ls -la "$NAME".* "${NAME}_src.tar.gz" | awk '{print $5, $9}' )
echo "完成: $OUT"
