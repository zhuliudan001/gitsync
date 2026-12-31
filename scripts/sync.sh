#!/usr/bin/env bash
# GitHub <-> Gitee bidirectional sync.
# Never enable set -x: tokens must never appear in command arguments, git config, or logs.
set -uo pipefail

GITEE_TOKEN="${GITEE_TOKEN:-}"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"
SOURCE_TOKEN="${SOURCE_TOKEN:-$GITHUB_TOKEN}"
GITEE_BASE_URL="${GITEE_BASE_URL:-https://gitee.com}"
GITEE_BASE_URL="${GITEE_BASE_URL%/}"
GITHUB_API_URL="${GITHUB_API_URL:-https://api.github.com}"
GITHUB_API_URL="${GITHUB_API_URL%/}"
GITHUB_REPOSITORY="${GITHUB_REPOSITORY:-}"
SOURCE_URL="${SOURCE_URL:-}"
STATE_REF="${STATE_REF:-refs/gitsync/state}"
CREATE_IF_MISSING="${CREATE_IF_MISSING:-false}"
GITEE_OWNER="${GITEE_OWNER:-}"
GITEE_REPO="${GITEE_REPO:-}"
GITEE_AUTH_USER="${GITEE_AUTH_USER:-}"
CONFLICT_ISSUE_TITLE="[GitSync] 同步冲突待处理"

# 只读 API（Gitee 预检 /user、目标仓库检查、默认分支查询、GitHub Issues 列表）的限流/网络重试：
# 仅对 HTTP 429、5xx 与 curl 网络错误（RESP_CODE=000，含 curl 28/35/56）退避重试；
# 401/403/404 等确定性结果立即返回，不浪费等待时间。
# 首次 + 最多 3 次重试，间隔默认 15s/30s/60s；API_RETRY_BUDGET 是本轮累计等待上限，
# 避免多个调用点在同一轮里叠加退避而逼近 job 超时（workflow 超时 15 分钟）。
API_RETRY_DELAYS="${GITSYNC_API_RETRY_DELAYS:-15 30 60}"
API_RETRY_BUDGET="${GITSYNC_API_RETRY_BUDGET:-120}"
API_RETRY_SPENT=0

if [ -z "$GITEE_TOKEN" ]; then
  echo "错误：必须设置 GITEE_TOKEN（Gitee 私人令牌，需 projects 权限；自动识别用户名需 user_info 权限）。" >&2
  exit 1
fi

if [ -z "$SOURCE_URL" ]; then
  if [ -z "$GITHUB_REPOSITORY" ]; then
    echo "错误：必须设置 GITHUB_REPOSITORY 或 SOURCE_URL 以确定 GitHub 源仓库。" >&2
    exit 1
  fi
  SOURCE_URL="https://github.com/${GITHUB_REPOSITORY}.git"
fi

if [ -z "$GITEE_REPO" ] && [ -n "$GITHUB_REPOSITORY" ]; then
  GITEE_REPO="${GITHUB_REPOSITORY#*/}"
fi

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/gitsync.XXXXXX")"
if [ -z "$TMP_ROOT" ] || [ ! -d "$TMP_ROOT" ]; then
  echo "错误：无法创建临时目录。" >&2
  exit 1
fi
chmod 700 "$TMP_ROOT" 2>/dev/null || true
trap 'rm -rf "$TMP_ROOT"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

ASKPASS="$TMP_ROOT/askpass.sh"
cat > "$ASKPASS" <<'EOF'
#!/usr/bin/env bash
case "${1-}" in
  *Username*|*username*) printf '%s' "${AUTH_USER:-}" ;;
  *) printf '%s' "${AUTH_PASS:-}" ;;
esac
EOF
chmod 700 "$ASKPASS"

export GIT_TERMINAL_PROMPT=0
export GCM_INTERACTIVE=Never

sanitize_into() {
  local s="$2"
  if [ -n "${GITEE_TOKEN:-}" ]; then s="${s//"$GITEE_TOKEN"/***}"; fi
  if [ -n "${SOURCE_TOKEN:-}" ]; then s="${s//"$SOURCE_TOKEN"/***}"; fi
  if [ -n "${GITHUB_TOKEN:-}" ]; then s="${s//"$GITHUB_TOKEN"/***}"; fi
  printf -v "$1" '%s' "$s"
}

# 认证失败、权限不足、保护分支、仓库不存在等确定性失败，重试也不会成功：
# 直接判为硬失败，避免每个引用白等 3+6 秒（引用较多时足以撞上工作流超时）。
is_retryable_failure() {
  ! printf '%s' "$1" | grep -Eqi 'terminal prompts disabled|Authentication failed|Permission denied|could not read (Username|Password)|\[remote rejected\]|hook declined|protected branch|Repository not found|does not appear to be a git repository|returned error: (401|403)'
}

with_auth() {
  local target="$1"
  shift
  if [ "$target" = "gh" ]; then
    AUTH_USER="x-access-token" AUTH_PASS="$SOURCE_TOKEN" GIT_ASKPASS="$ASKPASS" \
      git -c credential.helper= "$@"
  else
    AUTH_USER="$GITEE_AUTH_USER" AUTH_PASS="$GITEE_TOKEN" GIT_ASKPASS="$ASKPASS" \
      git -c credential.helper= "$@"
  fi
}

json_field() {
  node -e '
    const fs = require("fs");
    let obj;
    try { obj = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(0); }
    const v = obj && obj[process.env.FIELD_NAME];
    if (v !== undefined && v !== null) process.stdout.write(String(v));
  '
}

RESP_FILE="$TMP_ROOT/response.json"
CURL_CONF="$TMP_ROOT/curl.conf"
BODY_FILE="$TMP_ROOT/body.json"
CURL_ERR_FILE="$TMP_ROOT/curl.err"
RESP_CODE="000"

curl_run() {
  local method="$1" url="$2" body="${3-}" kind="$4"
  local code rc err
  {
    printf 'url = "%s"\n' "$url"
    printf 'request = "%s"\n' "$method"
    printf 'connect-timeout = 10\n'
    printf 'max-time = 30\n'
  } > "$CURL_CONF"
  if [ "$kind" = "gitee" ]; then
    printf 'header = "Content-Type: application/json"\n' >> "$CURL_CONF"
  else
    printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN" >> "$CURL_CONF"
    printf 'header = "Accept: application/vnd.github+json"\n' >> "$CURL_CONF"
    printf 'header = "X-GitHub-Api-Version: 2022-11-28"\n' >> "$CURL_CONF"
  fi
  chmod 600 "$CURL_CONF" 2>/dev/null || true
  if [ -n "$body" ]; then
    printf '%s' "$body" > "$BODY_FILE"
    code=$(curl -sS -o "$RESP_FILE" -w "%{http_code}" --config "$CURL_CONF" --data-binary @- < "$BODY_FILE" 2>"$CURL_ERR_FILE")
    rc=$?
  else
    code=$(curl -sS -o "$RESP_FILE" -w "%{http_code}" --config "$CURL_CONF" 2>"$CURL_ERR_FILE")
    rc=$?
  fi
  if [ "$rc" -ne 0 ]; then
    err=""
    if [ -f "$CURL_ERR_FILE" ]; then
      err=$(<"$CURL_ERR_FILE")
      sanitize_into err "$err"
    fi
    echo "HTTP 网络请求失败：${err}" >&2
    RESP_CODE="000"
    # curl 失败时不会写响应体；补一个空文件，避免调用方读取时出现 shell 报错。
    : > "$RESP_FILE"
    return 1
  fi
  RESP_CODE="$code"
  return 0
}

gitee_api() {
  local method="$1" api_path="$2" body="${3-}" sep="?"
  case "$api_path" in *\?*) sep="&" ;; esac
  curl_run "$method" "${GITEE_BASE_URL}${api_path}${sep}access_token=${GITEE_TOKEN}" "$body" gitee
}

# 429（限流）、5xx（服务端故障）与 curl 网络错误（RESP_CODE=000，含 curl 28/35/56）可重试；
# 其余状态码（400/401/403/404 等）是确定性结果，立即返回。
api_code_retryable() {
  case "${RESP_CODE:-000}" in
    429|5??|000) return 0 ;;
  esac
  return 1
}

# run_with_api_retry <描述> <命令...>：只读 API 调用的有界退避重试。
# 保持被包装命令的返回码与 RESP_CODE 契约，只在“可重试的瞬时失败”上追加等待。
run_with_api_retry() {
  local label="$1"
  shift
  local -a delays=()
  read -r -a delays <<< "$API_RETRY_DELAYS"
  local attempt=1 rc delay
  while :; do
    if "$@"; then rc=0; else rc=1; fi
    if ! api_code_retryable; then
      return "$rc"
    fi
    if [ "$attempt" -gt "${#delays[@]}" ]; then
      echo "错误：${label} 持续失败（HTTP ${RESP_CODE}），已重试 ${#delays[@]} 次仍未成功。HTTP 429 表示 Gitee 限流、5xx 表示服务端故障、000 表示网络不可达或超时（curl 000/28/35/56）；请稍后重试或降低同步频率。" >&2
      return "$rc"
    fi
    delay="${delays[$((attempt - 1))]}"
    if [ $((API_RETRY_SPENT + delay)) -gt "$API_RETRY_BUDGET" ]; then
      echo "提示：${label} 连续失败（HTTP ${RESP_CODE}），本轮退避等待已达上限 ${API_RETRY_BUDGET}s，不再重试。" >&2
      return "$rc"
    fi
    echo "提示：${label} 返回 HTTP ${RESP_CODE}（限流/网络类，可重试），${delay}s 后重试（第 ${attempt}/${#delays[@]} 次）。" >&2
    sleep "$delay"
    API_RETRY_SPENT=$((API_RETRY_SPENT + delay))
    attempt=$((attempt + 1))
  done
}

# 1. Resolve token login, GITEE_OWNER and GITEE_AUTH_USER
TOKEN_LOGIN=""
if [ -z "$GITEE_AUTH_USER" ] || [ -z "$GITEE_OWNER" ] || [ "$CREATE_IF_MISSING" = "true" ]; then
  if ! run_with_api_retry "校验 Gitee 令牌并查询用户名（GET /api/v5/user）" gitee_api GET "/api/v5/user" || [[ ! "$RESP_CODE" =~ ^2 ]]; then
    api_msg=$(FIELD_NAME="message" json_field < "$RESP_FILE" 2>/dev/null || true)
    sanitize_into api_msg "$api_msg"
    echo "错误：访问 Gitee /user 校验令牌或查询用户名失败（HTTP ${RESP_CODE}）${api_msg:+：$api_msg}。请确认令牌有效且已勾选 user_info（查询用户名，默认已勾）与 projects（仓库）权限；若无 user_info 权限且已明确目标属主与认证账号，可同时指定 GITEE_AUTH_USER 与 GITEE_OWNER 跳过 /user 查询。" >&2
    exit 1
  fi
  TOKEN_LOGIN=$(FIELD_NAME="login" json_field < "$RESP_FILE" 2>/dev/null || true)
  if [ -z "$TOKEN_LOGIN" ]; then
    echo "错误：无法从 Gitee /user 响应中解析 login。" >&2
    exit 1
  fi
  if [ -z "$GITEE_AUTH_USER" ]; then GITEE_AUTH_USER="$TOKEN_LOGIN"; fi
  if [ -z "$GITEE_OWNER" ]; then GITEE_OWNER="$TOKEN_LOGIN"; fi
fi

if [ -z "$GITEE_REPO" ] && [ -z "${TARGET_URL:-}" ]; then
  echo "错误：无法确定 GITEE_REPO（未提供 GITEE_REPO 或 GITHUB_REPOSITORY）。" >&2
  exit 1
fi

if [ -z "${TARGET_URL:-}" ]; then
  TARGET_URL="${GITEE_BASE_URL}/${GITEE_OWNER}/${GITEE_REPO}.git"
fi

# 2. Optionally create missing Gitee repository
if [ "$CREATE_IF_MISSING" = "true" ]; then
  if ! run_with_api_retry "检查 Gitee 目标仓库（GET /api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}）" gitee_api GET "/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}"; then
    echo "错误：查询 Gitee 目标仓库失败。" >&2
    exit 1
  fi
  if [ "$RESP_CODE" = "404" ]; then
    if [ -z "$TOKEN_LOGIN" ] || [ "$GITEE_OWNER" != "$TOKEN_LOGIN" ]; then
      echo "错误：目标仓库 ${GITEE_OWNER}/${GITEE_REPO} 不存在，且属主不是令牌本人（${TOKEN_LOGIN:-未知}）。自动建仓仅支持个人账号，请先手动在 Gitee 创建该仓库或改用个人命名空间。" >&2
      exit 1
    fi
    repo_body=$(REPO_NAME="$GITEE_REPO" node -e 'process.stdout.write(JSON.stringify({name: process.env.REPO_NAME, auto_init: false}))')
    if ! gitee_api POST "/api/v5/user/repos" "$repo_body" || [[ ! "$RESP_CODE" =~ ^2 ]]; then
      api_msg=$(FIELD_NAME="message" json_field < "$RESP_FILE" 2>/dev/null || true)
      sanitize_into api_msg "$api_msg"
      echo "错误：自动创建 Gitee 仓库 ${GITEE_OWNER}/${GITEE_REPO} 失败（HTTP ${RESP_CODE}）${api_msg:+：$api_msg}。" >&2
      exit 1
    fi
    echo "已自动创建 Gitee 仓库：${GITEE_OWNER}/${GITEE_REPO}"
  elif [[ ! "$RESP_CODE" =~ ^2 ]]; then
    echo "错误：检查 Gitee 仓库 ${GITEE_OWNER}/${GITEE_REPO} 时返回 HTTP ${RESP_CODE}。" >&2
    exit 1
  fi
fi

# 3. Prepare temporary bare repo and fetch refs into isolated namespaces
REPO_DIR="$TMP_ROOT/work.git"
if ! git init --bare "$REPO_DIR" >/dev/null 2>&1; then
  echo "错误：初始化临时 bare 仓库失败。" >&2
  exit 1
fi
git -C "$REPO_DIR" remote add gh "$SOURCE_URL"
git -C "$REPO_DIR" remote add gitee "$TARGET_URL"

export GIT_AUTHOR_NAME="gitsync-bot"
export GIT_AUTHOR_EMAIL="gitsync-bot@users.noreply.github.com"
export GIT_COMMITTER_NAME="gitsync-bot"
export GIT_COMMITTER_EMAIL="gitsync-bot@users.noreply.github.com"

fetch_remote() {
  local remote="$1"
  shift
  local attempt out rc
  for attempt in 1 2 3; do
    out=$(with_auth "$remote" -C "$REPO_DIR" fetch "$remote" "$@" 2>&1)
    rc=$?
    sanitize_into out "$out"
    if [ "$rc" -eq 0 ]; then
      return 0
    fi
    if ! is_retryable_failure "$out"; then
      break
    fi
    if [ "$attempt" -lt 3 ]; then
      sleep $((attempt * 3))
    fi
  done
  echo "错误：从 ${remote} 拉取引用失败：${out}" >&2
  return 1
}

# GitHub 分支、标签与上次状态快照合并到同一次 fetch，省掉一次独立网络往返。
# 状态快照用命名空间通配符拉取而非精确 refspec：首次运行时远端尚无该引用，
# 精确 refspec 会让整次 fetch 失败，通配符无匹配时则是静默的空操作。
STATE_NS="${STATE_REF%/*}"
STATE_NS_OK=0
case "$STATE_NS" in
  refs|refs/heads|refs/tags|refs/remotes) ;;
  refs/?*) STATE_NS_OK=1 ;;
esac
GH_FETCH_SPECS=(
  "+refs/heads/*:refs/remotes/gh/heads/*"
  "+refs/tags/*:refs/remotes/gh/tags/*"
)
if [ "$STATE_NS_OK" = "1" ]; then
  GH_FETCH_SPECS+=("+${STATE_NS}/*:${STATE_NS}/*")
fi
fetch_remote gh "${GH_FETCH_SPECS[@]}" || exit 1
fetch_remote gitee "+refs/heads/*:refs/remotes/gitee/heads/*" "+refs/tags/*:refs/remotes/gitee/tags/*" || exit 1

# 自定义 STATE_REF 层级过浅或与分支/标签命名空间重叠时退回单独拉取（缺失时忽略）。
if [ "$STATE_NS_OK" != "1" ]; then
  with_auth gh -C "$REPO_DIR" fetch gh "+${STATE_REF}:${STATE_REF}" >/dev/null 2>&1 || true
fi

# 4. Load previous state snapshot
declare -A PREV_STATE=()
declare -A NEXT_STATE=()
prev_state_sha=$(git -C "$REPO_DIR" rev-parse --verify -q "$STATE_REF" 2>/dev/null || true)
prev_snapshot_text=""
if [ -n "$prev_state_sha" ]; then
  prev_snapshot_text=$(git -C "$REPO_DIR" show "${prev_state_sha}:state" 2>/dev/null | tr -d '\r' || true)
fi
while IFS= read -r line; do
  [ -z "$line" ] && continue
  read -r typ name pgh pg <<< "$line"
  if [ "$typ" = "branch" ] || [ "$typ" = "tag" ]; then
    case "${pgh}${pg}" in
      00|01|10|11) PREV_STATE["${typ}:${name}"]="${pgh}${pg}" ;;
    esac
  fi
done <<< "$prev_snapshot_text"

declare -A GH_BRANCHES=() G_BRANCHES=() GH_TAGS=() G_TAGS=()
load_ref_map() {
  local prefix="$1" arr_name="$2" ref oid
  local -n map_ref="$arr_name"
  while IFS=' ' read -r ref oid; do
    [ -z "$ref" ] || [ -z "$oid" ] && continue
    map_ref["${ref#"$prefix"}"]="$oid"
  done < <(git -C "$REPO_DIR" for-each-ref --format='%(refname) %(objectname)' "$prefix")
}
load_ref_map "refs/remotes/gh/heads/" "GH_BRANCHES"
load_ref_map "refs/remotes/gitee/heads/" "G_BRANCHES"
load_ref_map "refs/remotes/gh/tags/" "GH_TAGS"
load_ref_map "refs/remotes/gitee/tags/" "G_TAGS"

# ---------------------------------------------------------------------------
# 推送三段式（批量、非原子）：
#   A. 决策：只产出推送意图（remote/oid/dst/kind/key/label），不做任何网络写操作；
#   B. 执行：同一 remote 的多条 refspec 合并成一次 `git push --porcelain`
#      （不使用 --atomic、逐条不加 `+`），再按 --porcelain 状态行逐引用解析；
#   C. 回填：只认远端实际状态行决定快照取值，未确认成功的引用一律回落到上一轮状态。
# 合批不改变单引用判定结果：引用级拒绝（non-fast-forward/already exists 等）不重试、
# 留待下一轮收敛；认证、保护分支等确定性拒绝立即判硬失败；只有连接级失败整批重试（≤3 次）。
# ---------------------------------------------------------------------------
HARD_FAILED=0
NET_FAILED=0

declare -a PUSH_REMOTE=() PUSH_OID=() PUSH_DST=() PUSH_KIND=() PUSH_KEY=() PUSH_LABEL=()
declare -a PUSH_DEPENDENT=() PUSH_RESULT=() PUSH_DETAIL=()
declare -A STATE_FALLBACK=()

# add_push_intent <remote> <oid> <dst> <branch|tag|state> <key> <label> <dependent>
# dependent=1 表示该引用的推送结果决定快照取值：未成功时必须沿用上一轮快照。
add_push_intent() {
  PUSH_REMOTE+=("$1"); PUSH_OID+=("$2"); PUSH_DST+=("$3")
  PUSH_KIND+=("$4"); PUSH_KEY+=("$5"); PUSH_LABEL+=("$6")
  PUSH_DEPENDENT+=("${7:-0}")
  PUSH_RESULT+=("")
  PUSH_DETAIL+=("")
}

TAB=$'\t'
declare -A BATCH_FLAG=() BATCH_SUMMARY=()

# 解析 `git push --porcelain` 的状态行：<flag> \t <from>:<to> \t <summary>
# 只认真正的状态行（"To <url>"、"Done"、git hint 等一律忽略），返回是否至少解析到一行。
parse_push_status() {
  local out="$1" line first second pair summary dst found=0
  BATCH_FLAG=()
  BATCH_SUMMARY=()
  while IFS= read -r line; do
    line="${line%$'\r'}"
    first="${line:0:1}"
    second="${line:1:1}"
    [ "$second" = "$TAB" ] || continue
    case "$first" in
      ' '|'+'|'*'|'!'|'=') ;;
      *) continue ;;
    esac
    pair="${line:2}"
    case "$pair" in
      *"$TAB"*) ;;
      *) continue ;;
    esac
    summary="${pair#*"$TAB"}"
    dst="${pair%%"$TAB"*}"
    dst="${dst#*:}"
    [ -n "$dst" ] || continue
    BATCH_FLAG["$dst"]="$first"
    BATCH_SUMMARY["$dst"]="$summary"
    found=1
  done <<< "$out"
  [ "$found" -eq 1 ]
}

# 引用级判定只依赖远端状态行：
#   ok    = 已是最新 / 新建 / 快进
#   defer = 并发拒绝（下一轮自动收敛，本轮不重试）
#   hard  = 确定性拒绝（认证、保护分支、权限等，重试不会成功）
classify_push_status() {
  case "$1" in
    ' '|'+'|'*'|'=') printf 'ok'; return 0 ;;
  esac
  case "$2" in
    *'non-fast-forward'*|*'fetch first'*|*'already exists'*|*'stale info'*|*'failed to update ref'*|*'cannot lock ref'*) printf 'defer' ;;
    *) printf 'hard' ;;
  esac
}

push_troubleshoot_hint() {
  echo "排查建议：1) 检查令牌权限（Gitee 令牌需 projects 权限）；2) 检查目标平台保护分支是否拦截了推送（Gitee 保护分支/GitHub Rulesets 需放行或调整规则）；3) 确认目标仓库存在。" >&2
}

# push_batch <remote> <intent index...>：该 remote 的全部意图合并为一次非原子推送。
# 引用级结果写到 PUSH_RESULT/PUSH_DETAIL；脚本级返回 0 表示批量推送流程已处理完
# （引用被拒绝不算脚本级失败，只有 HARD_FAILED 才影响退出码）。
push_batch() {
  local remote="$1"
  shift
  local -a idxs=("$@")
  local -a specs=()
  local i attempt out rc dst flag summary verdict any_hard
  for i in "${idxs[@]}"; do
    specs+=("${PUSH_OID[$i]}:${PUSH_DST[$i]}")
  done
  for attempt in 1 2 3; do
    out=$(with_auth "$remote" -C "$REPO_DIR" push --porcelain "$remote" "${specs[@]}" 2>&1)
    rc=$?
    sanitize_into out "$out"
    if [ "$rc" -eq 0 ]; then
      parse_push_status "$out" || true
      for i in "${idxs[@]}"; do
        PUSH_RESULT[$i]="ok"
        PUSH_DETAIL[$i]="${BATCH_SUMMARY[${PUSH_DST[$i]}]:-}"
      done
      return 0
    fi
    if parse_push_status "$out"; then
      # 有状态行：引用级结果以状态行为准，绝不整批重试。
      any_hard=0
      for i in "${idxs[@]}"; do
        dst="${PUSH_DST[$i]}"
        if [ -z "${BATCH_FLAG[$dst]:-}" ]; then
          # 没有该引用的状态行就无法确认远端结果，不能乐观记成成功。
          PUSH_RESULT[$i]="hard"
          PUSH_DETAIL[$i]="未收到该引用的远端状态行"
          any_hard=1
          continue
        fi
        flag="${BATCH_FLAG[$dst]}"
        summary="${BATCH_SUMMARY[$dst]}"
        verdict=$(classify_push_status "$flag" "$summary")
        PUSH_RESULT[$i]="$verdict"
        PUSH_DETAIL[$i]="$summary"
        if [ "$verdict" = "hard" ]; then any_hard=1; fi
      done
      if [ "$any_hard" -eq 1 ]; then
        HARD_FAILED=1
        echo "错误：推送到 ${remote} 出现确定性拒绝（引用级失败不重试）：${out}" >&2
        push_troubleshoot_hint
      fi
      return 0
    fi
    # 无状态行：只可能是连接/传输层问题。确定性拒因（认证、仓库不存在等）不重试。
    if ! is_retryable_failure "$out"; then
      for i in "${idxs[@]}"; do
        PUSH_RESULT[$i]="hard"
        PUSH_DETAIL[$i]="确定性失败（未重试）"
      done
      HARD_FAILED=1
      echo "错误：推送到 ${remote} 失败（确定性失败，未重试）：${out}" >&2
      push_troubleshoot_hint
      return 1
    fi
    if [ "$attempt" -lt 3 ]; then
      sleep $((attempt * 3))
    fi
  done
  for i in "${idxs[@]}"; do
    PUSH_RESULT[$i]="hard"
    PUSH_DETAIL[$i]="连接级失败（已重试 3 次）"
  done
  # 连接级失败重试耗尽不属于“确定性拒绝”，用独立标记驱动非零退出，HARD_FAILED 仍只表示确定性拒绝。
  NET_FAILED=1
  echo "错误：推送到 ${remote} 连接级失败（已重试 3 次）：${out}" >&2
  push_troubleshoot_hint
  return 1
}

# batch_indices <remote>：收集该 remote 尚未有推送结果的意图索引到 BATCH_IDX。
BATCH_IDX=()
batch_indices() {
  BATCH_IDX=()
  local i
  for i in "${!PUSH_REMOTE[@]}"; do
    if [ "${PUSH_REMOTE[$i]}" = "$1" ] && [ -z "${PUSH_RESULT[$i]}" ]; then
      BATCH_IDX+=("$i")
    fi
  done
}

run_remote_batch() {
  batch_indices "$1"
  if [ "${#BATCH_IDX[@]}" -gt 0 ]; then
    push_batch "$1" "${BATCH_IDX[@]}"
  fi
  return 0
}

CONFLICT_BRANCHES=()
CONFLICT_TAGS=()

# 5. 阶段 A：分支决策（只产出推送意图，不做网络写操作）
branches=$(printf '%s\n' "${!GH_BRANCHES[@]}" "${!G_BRANCHES[@]}" | sed '/^$/d' | sort -u)
while IFS= read -r b; do
  [ -z "$b" ] && continue
  sha_gh="${GH_BRANCHES[$b]:-}"
  sha_g="${G_BRANCHES[$b]:-}"
  in_gh=0; [ -n "$sha_gh" ] && in_gh=1
  in_g=0; [ -n "$sha_g" ] && in_g=1

  prev_code=${PREV_STATE["branch:${b}"]:-00}
  prev_gh="${prev_code:0:1}"

  next_code="${in_gh}${in_g}"
  dst="refs/heads/${b}"

  if [ "$in_gh" = "1" ] && [ "$in_g" = "1" ]; then
    next_code="11"
    if [ "$sha_gh" != "$sha_g" ]; then
      # 一次 merge-base 同时判定祖先关系与是否存在共同祖先，替代原来 2~3 次子进程。
      mb_sha=$(git -C "$REPO_DIR" merge-base "$sha_gh" "$sha_g" 2>/dev/null || true)
      if [ -z "$mb_sha" ]; then
        CONFLICT_BRANCHES+=("${b}（两端历史无共同祖先，未自动合并）")
      elif [ "$mb_sha" = "$sha_gh" ]; then
        add_push_intent gh "$sha_g" "$dst" branch "branch:${b}" "分支 ${b}（Gitee 快进）" 0
      elif [ "$mb_sha" = "$sha_g" ]; then
        add_push_intent gitee "$sha_gh" "$dst" branch "branch:${b}" "分支 ${b}（GitHub 快进）" 0
      else
        merge_out=$(git -C "$REPO_DIR" merge-tree --write-tree "$sha_gh" "$sha_g" 2>&1)
        merge_rc=$?
        if [ "$merge_rc" -eq 0 ]; then
          tree_oid="${merge_out%%$'\n'*}"
          tree_oid="${tree_oid%$'\r'}"
          merge_sha=$(printf 'Merge branch %s between GitHub and Gitee\n' "$b" | git -C "$REPO_DIR" commit-tree "$tree_oid" -p "$sha_gh" -p "$sha_g")
          echo "分支 ${b} 分叉已自动合并（${merge_sha}），推送到两端。"
          # 两端都已存在该分支，合并提交推送成败不影响快照取值（仍为 11）。
          add_push_intent gh "$merge_sha" "$dst" branch "branch:${b}" "合并分支 ${b}" 0
          add_push_intent gitee "$merge_sha" "$dst" branch "branch:${b}" "合并分支 ${b}" 0
        elif [ "$merge_rc" -eq 129 ]; then
          # Git < 2.38 不支持 --write-tree，用法错误固定退出码 129（比匹配可能被本地化的 usage 文本可靠）。
          HARD_FAILED=1
          sanitize_into merge_out "$merge_out"
          echo "错误：git merge-tree --write-tree 不可用（需要 Git >= 2.38）：${merge_out}" >&2
        else
          CONFLICT_BRANCHES+=("$b")
        fi
      fi
    fi
  elif [ "$in_gh" = "1" ] && [ "$in_g" = "0" ]; then
    if [ "$prev_gh" = "0" ]; then
      add_push_intent gitee "$sha_gh" "$dst" branch "branch:${b}" "新增分支 ${b}（GitHub -> Gitee）" 1
      # 推送未成功时沿用上轮状态（通常 00=从未见过）：记成 (1,0) 会让下轮误判为“对端已删除”而永久不再重试。
      STATE_FALLBACK["branch:${b}"]="$prev_code"
      next_code="11"
    else
      echo "分支 ${b} 在 Gitee 已被删除，按“不传播删除”保持 GitHub 单边存在（不回推复活）。"
      next_code="10"
    fi
  elif [ "$in_gh" = "0" ] && [ "$in_g" = "1" ]; then
    prev_g="${prev_code:1:1}"
    if [ "$prev_g" = "0" ]; then
      add_push_intent gh "$sha_g" "$dst" branch "branch:${b}" "新增分支 ${b}（Gitee -> GitHub）" 1
      STATE_FALLBACK["branch:${b}"]="$prev_code"
      next_code="11"
    else
      echo "分支 ${b} 在 GitHub 已被删除，按“不传播删除”保持 Gitee 单边存在（不回推复活）。"
      next_code="01"
    fi
  fi
  NEXT_STATE["branch:${b}"]="$next_code"
done <<< "$branches"

# 6. 阶段 A：标签决策（同样只产出推送意图）
tags=$(printf '%s\n' "${!GH_TAGS[@]}" "${!G_TAGS[@]}" | sed '/^$/d' | sort -u)
while IFS= read -r t; do
  [ -z "$t" ] && continue
  sha_gh="${GH_TAGS[$t]:-}"
  sha_g="${G_TAGS[$t]:-}"
  in_gh=0; [ -n "$sha_gh" ] && in_gh=1
  in_g=0; [ -n "$sha_g" ] && in_g=1

  prev_code=${PREV_STATE["tag:${t}"]:-00}
  prev_gh="${prev_code:0:1}"
  prev_g="${prev_code:1:1}"

  next_code="${in_gh}${in_g}"
  dst="refs/tags/${t}"

  if [ "$in_gh" = "1" ] && [ "$in_g" = "1" ]; then
    next_code="11"
    if [ "$sha_gh" != "$sha_g" ]; then
      CONFLICT_TAGS+=("${t}（GitHub: ${sha_gh:0:12}, Gitee: ${sha_g:0:12}）")
    fi
  elif [ "$in_gh" = "1" ] && [ "$in_g" = "0" ]; then
    if [ "$prev_gh" = "0" ]; then
      add_push_intent gitee "$sha_gh" "$dst" tag "tag:${t}" "新增标签 ${t}（GitHub -> Gitee）" 1
      # 同分支：推送未成功时沿用上轮状态，避免下轮误判为“对端已删除”而不再重试。
      STATE_FALLBACK["tag:${t}"]="$prev_code"
      next_code="11"
    else
      echo "标签 ${t} 在 Gitee 已被删除，按“不传播删除”保持 GitHub 单边存在（不回推复活）。"
      next_code="10"
    fi
  elif [ "$in_gh" = "0" ] && [ "$in_g" = "1" ]; then
    if [ "$prev_g" = "0" ]; then
      add_push_intent gh "$sha_g" "$dst" tag "tag:${t}" "新增标签 ${t}（Gitee -> GitHub）" 1
      STATE_FALLBACK["tag:${t}"]="$prev_code"
      next_code="11"
    else
      echo "标签 ${t} 在 GitHub 已被删除，按“不传播删除”保持 Gitee 单边存在（不回推复活）。"
      next_code="01"
    fi
  fi
  NEXT_STATE["tag:${t}"]="$next_code"
done <<< "$tags"

# 7. 阶段 B：同一 remote 的多引用合并为一次非原子批量推送
#    gitee 批次先执行（其结果也是快照的输入）；gh 批次中若有“推送结果决定快照”的意图，
#    必须先执行，快照才能按实际状态行回填。
run_remote_batch gitee
GH_HAS_DEPENDENT=0
for i in "${!PUSH_REMOTE[@]}"; do
  if [ "${PUSH_REMOTE[$i]}" = "gh" ] && [ "${PUSH_DEPENDENT[$i]}" = "1" ]; then
    GH_HAS_DEPENDENT=1
  fi
done
if [ "$GH_HAS_DEPENDENT" = "1" ]; then
  run_remote_batch gh
fi

# 8. 阶段 C：只按远端实际状态行回填快照；未确认成功的引用一律回落到上一轮状态
for i in "${!PUSH_REMOTE[@]}"; do
  [ "${PUSH_KIND[$i]}" = "state" ] && continue
  [ "${PUSH_DEPENDENT[$i]}" = "1" ] || continue
  if [ "${PUSH_RESULT[$i]}" != "ok" ]; then
    NEXT_STATE["${PUSH_KEY[$i]}"]="${STATE_FALLBACK[${PUSH_KEY[$i]}]:-00}"
  fi
done

# 9. 状态快照（仅内容变化时生成新提交），与同 remote 尚未推送的业务引用合批推送
snapshot_text=""
while IFS= read -r key; do
  [ -z "$key" ] && continue
  val="${NEXT_STATE[$key]}"
  [ "$val" = "00" ] && continue
  snapshot_text+="${key%%:*} ${key#*:} ${val:0:1} ${val:1:1}"$'\n'
done < <(printf '%s\n' "${!NEXT_STATE[@]}" | sort -u)

prev_normalized="${prev_snapshot_text%$'\n'}"
next_normalized="${snapshot_text%$'\n'}"

if [ "$prev_normalized" != "$next_normalized" ] || [ -z "$prev_state_sha" ]; then
  blob_sha=$(printf '%s' "$snapshot_text" | git -C "$REPO_DIR" hash-object -w --stdin)
  tree_sha=$(printf '100644 blob %s\tstate\n' "$blob_sha" | git -C "$REPO_DIR" mktree)
  if [ -n "$prev_state_sha" ]; then
    state_commit=$(printf 'chore: update GitSync state snapshot\n' | git -C "$REPO_DIR" commit-tree "$tree_sha" -p "$prev_state_sha")
  else
    state_commit=$(printf 'chore: update GitSync state snapshot\n' | git -C "$REPO_DIR" commit-tree "$tree_sha")
  fi
  # 快照 refspec 与同 remote 的业务引用共用一次批量推送（仅在快照内容不依赖该批次结果时才会同时存在）。
  add_push_intent gh "$state_commit" "$STATE_REF" state "state" "同步状态快照" 0
fi

run_remote_batch gh

# 10. 输出逐引用结果（状态行 → 可读结论）
for i in "${!PUSH_REMOTE[@]}"; do
  case "${PUSH_RESULT[$i]}" in
    ok)
      echo "已推送 ${PUSH_LABEL[$i]} -> ${PUSH_REMOTE[$i]}"
      ;;
    defer)
      echo "提示：推送 ${PUSH_LABEL[$i]} -> ${PUSH_REMOTE[$i]} 被远端拒绝（${PUSH_DETAIL[$i]}），本轮跳过、下一轮自动收敛。"
      ;;
    *)
      echo "错误：推送 ${PUSH_LABEL[$i]} -> ${PUSH_REMOTE[$i]} 未成功（${PUSH_DETAIL[$i]}）。" >&2
      ;;
  esac
  if [ "${PUSH_KIND[$i]}" = "state" ] && [ "${PUSH_RESULT[$i]}" != "ok" ]; then
    echo "提示：状态快照本轮未写入远端（不影响业务分支/标签结果，下轮自动重试）。" >&2
  fi
done

# 11. Align Gitee default branch with GitHub (best-effort, warnings only)
if [ -n "$GITEE_OWNER" ] && [ -n "$GITEE_REPO" ]; then
  gh_ls_out=$(with_auth gh -C "$REPO_DIR" ls-remote --symref gh HEAD 2>/dev/null || true)
  gh_first_line="${gh_ls_out%%$'\n'*}"
  gh_first_line="${gh_first_line%$'\r'}"
  gh_default=""
  case "$gh_first_line" in
    ref:\ refs/heads/*)
      gh_default="${gh_first_line#ref: refs/heads/}"
      gh_default="${gh_default%%[[:space:]]*}"
      ;;
  esac
  if [ -n "$gh_default" ]; then
    if run_with_api_retry "查询 Gitee 仓库默认分支（GET /api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}）" gitee_api GET "/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}" && [[ "$RESP_CODE" =~ ^2 ]]; then
      g_default=$(FIELD_NAME="default_branch" json_field < "$RESP_FILE" 2>/dev/null || true)
      if [ -n "$g_default" ] && [ "$g_default" != "$gh_default" ]; then
        # Gitee 要求 PATCH body 中 name 必填，缺省会返回 400 {"messages":["name is missing"]}。
        patch_body=$(REPO_NAME="$GITEE_REPO" DEF_BRANCH="$gh_default" node -e 'process.stdout.write(JSON.stringify({name: process.env.REPO_NAME, default_branch: process.env.DEF_BRANCH}))')
        if gitee_api PATCH "/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}" "$patch_body" && [[ "$RESP_CODE" =~ ^2 ]]; then
          echo "已将 Gitee 默认分支由 ${g_default} 对齐为 ${gh_default}。"
        else
          echo "警告：对齐 Gitee 默认分支失败（HTTP ${RESP_CODE}），不影响代码同步结果。" >&2
        fi
      fi
    else
      echo "警告：查询 Gitee 仓库默认分支信息失败，跳过默认分支对齐。" >&2
    fi
  fi
fi

# 12. Conflict Issue lifecycle on GitHub
list_open_conflict_issues() {
  if ! run_with_api_retry "查询 GitHub Issues 列表" curl_run GET "${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/issues?state=open&per_page=100" "" github; then
    echo "警告：查询 GitHub Issues 网络失败。" >&2
    echo ""
    return 0
  fi
  if [[ ! "$RESP_CODE" =~ ^2 ]]; then
    echo "警告：查询 GitHub Issues 返回 HTTP ${RESP_CODE}。" >&2
    echo ""
    return 0
  fi
  CONFLICT_ISSUE_TITLE="$CONFLICT_ISSUE_TITLE" node -e '
    const fs = require("fs");
    let list = [];
    try { list = JSON.parse(fs.readFileSync(0, "utf8")); } catch { process.exit(0); }
    if (!Array.isArray(list)) process.exit(0);
    const nums = list
      .filter(i => i && i.title === process.env.CONFLICT_ISSUE_TITLE && !i.pull_request)
      .map(i => String(i.number));
    process.stdout.write(nums.join(" "));
  ' < "$RESP_FILE" 2>/dev/null || true
}

patch_issue() {
  local number="$1" payload="$2"
  curl_run PATCH "${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/issues/${number}" "$payload" github
}

if [ -n "$GITHUB_TOKEN" ] && [ -n "$GITHUB_REPOSITORY" ]; then
  open_issues=$(list_open_conflict_issues)
  first_issue=${open_issues%% *}

  if [ "${#CONFLICT_BRANCHES[@]}" -gt 0 ] || [ "${#CONFLICT_TAGS[@]}" -gt 0 ]; then
    body_text="检测到 GitHub ↔ Gitee 双向同步冲突，本轮未覆盖任何一端的冲突引用。"$'\n\n'
    if [ "${#CONFLICT_BRANCHES[@]}" -gt 0 ]; then
      body_text+="### 存在冲突的分支"$'\n'
      for item in "${CONFLICT_BRANCHES[@]}"; do
        body_text+="- \`${item}\`"$'\n'
      done
      body_text+=$'\n'
    fi
    if [ "${#CONFLICT_TAGS[@]}" -gt 0 ]; then
      body_text+="### 指向不同提交的同名标签（不会自动覆盖）"$'\n'
      for item in "${CONFLICT_TAGS[@]}"; do
        body_text+="- \`${item}\`"$'\n'
      done
      body_text+=$'\n'
    fi
    body_text+="### 如何处理"$'\n'
    body_text+="1. 在本地拉取 GitHub 与 Gitee 两端分支，手动执行 \`git merge\`（或 rebase）解决冲突。"$'\n'
    body_text+="2. 将解决后的结果推送到任意一端（同名标签冲突请删除错误标签或改推新标签名，确认后再同步）。"$'\n'
    body_text+="3. 下一轮同步检测到无冲突后，会自动完成收敛并关闭本 Issue。"$'\n'

    echo "检测到同步冲突："
    for item in ${CONFLICT_BRANCHES[@]+"${CONFLICT_BRANCHES[@]}"}; do echo "  - 分支冲突: $item"; done
    for item in ${CONFLICT_TAGS[@]+"${CONFLICT_TAGS[@]}"}; do echo "  - 标签冲突: $item"; done

    payload=$(PAYLOAD_TITLE="$CONFLICT_ISSUE_TITLE" PAYLOAD_BODY="$body_text" node -e 'process.stdout.write(JSON.stringify({title: process.env.PAYLOAD_TITLE, body: process.env.PAYLOAD_BODY}))')
    if [ -n "$first_issue" ]; then
      if patch_issue "$first_issue" "$payload" && [[ "$RESP_CODE" =~ ^2 ]]; then
        echo "已更新 GitHub 冲突 Issue #${first_issue}。"
      else
        echo "警告：更新冲突 Issue 失败（HTTP ${RESP_CODE}）。" >&2
      fi
      for extra in $open_issues; do
        if [ "$extra" != "$first_issue" ]; then
          close_payload='{"state":"closed"}'
          patch_issue "$extra" "$close_payload" >/dev/null 2>&1 || true
        fi
      done
    else
      if curl_run POST "${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/issues" "$payload" github && [[ "$RESP_CODE" =~ ^2 ]]; then
        new_num=$(FIELD_NAME="number" json_field < "$RESP_FILE" 2>/dev/null || true)
        echo "已创建 GitHub 冲突 Issue #${new_num:-?}。"
      else
        echo "警告：创建冲突 Issue 失败（HTTP ${RESP_CODE}），冲突清单见上方日志。" >&2
      fi
    fi
  else
    if [ -n "$open_issues" ]; then
      close_payload='{"state":"closed"}'
      for num in $open_issues; do
        if patch_issue "$num" "$close_payload" && [[ "$RESP_CODE" =~ ^2 ]]; then
          echo "同步已无冲突，已自动关闭冲突 Issue #${num}。"
        else
          echo "警告：自动关闭冲突 Issue #${num} 失败（HTTP ${RESP_CODE}）。" >&2
        fi
      done
    fi
  fi
elif [ "${#CONFLICT_BRANCHES[@]}" -gt 0 ] || [ "${#CONFLICT_TAGS[@]}" -gt 0 ]; then
  echo "警告：未提供 GITHUB_TOKEN，无法创建冲突 Issue。冲突分支数：${#CONFLICT_BRANCHES[@]}，冲突标签数：${#CONFLICT_TAGS[@]}" >&2
  for item in ${CONFLICT_BRANCHES[@]+"${CONFLICT_BRANCHES[@]}"}; do echo "  - 分支冲突: $item" >&2; done
  for item in ${CONFLICT_TAGS[@]+"${CONFLICT_TAGS[@]}"}; do echo "  - 标签冲突: $item" >&2; done
fi

if [ "${#CONFLICT_BRANCHES[@]}" -gt 0 ] || [ "${#CONFLICT_TAGS[@]}" -gt 0 ] || [ "$HARD_FAILED" -ne 0 ] || [ "$NET_FAILED" -ne 0 ]; then
  exit 1
fi

echo "双向同步完成，当前无冲突。"
exit 0
