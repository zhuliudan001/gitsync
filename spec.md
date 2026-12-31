# GitHub 与 Gitee 双向同步项目 Spec

## Why
用户希望 GitHub 与 Gitee 双向同步：任意一端 push 的分支与标签更新都能自动收敛到另一端，无需自备公网服务器或本地电脑常开。双向同步必须妥善处理两端同时修改的历史分叉、防止循环触发、避免误删和“删除后复活”，并提供一键初始化工具降低配置成本。

## What Changes
- 核心同步脚本 `scripts/sync.sh` 从单向镜像改为 **GitHub ↔ Gitee 双向收敛同步**：支持单边快进、基于 `git merge-tree` 的无冲突自动合并、冲突不覆盖与 GitHub Issue 告警/自动关闭、基于 4 状态快照的“不传播删除且不复活”语义。
- 触发机制：GitHub `push` 即时触发（顺带收敛 Gitee 更新）+ `workflow_dispatch` 手动立即触发；默认不配置定时触发，需要定时可在 workflow 中自行启用 `schedule`。
- 状态存储：上次同步后的引用存在快照保存在 GitHub 仓库隐藏 ref `refs/gitsync/state`（不在分支列表显示、不触发 `push` 工作流、不推送给 Gitee），无需数据库或额外服务。
- 安全凭证注入：通过临时 `GIT_ASKPASS` 脚本与环境变量传递凭证，令牌不写入远端 URL、`.git/config`、命令行参数或日志；GitHub 侧使用内置 `GITHUB_TOKEN`。
- 保留复合 Action `action.yml`（`using: composite`）与零三方 npm 依赖的 CLI（`bin/gitsync.mjs` + `package.json`），生成的 workflow 为内联双向脚本的自包含工作流，声明双向所需的 `contents: write` 与 `issues: write` 最小权限。
- 更新离线自动化测试（Node 内置 `node:test` + Git Bash 本地 bare 仓库 + 本地 Mock Gitee API 与 Mock GitHub Issues API）、仓库自身 CI 工作流 `.github/workflows/ci.yml` 及中文使用文档 `README.md`。

## Impact
- Affected specs: 修改能力 `github-gitee-mirror` → 重定义为 `github-gitee-bidirectional`（双向收敛同步）、更新 `gitsync-cli`（生成双向同步自包含工作流）
- Affected code: 当前 `d:\开发\GitSync` 下规格文件更新（`.trae/specs/sync-github-to-gitee/spec.md`、`tasks.md`、`checklist.md` 及根目录副本 `spec.md`）；后续实现阶段新增/更新：
  - `package.json`（零 `dependencies`，`bin.gitsync` 指向 `bin/gitsync.mjs`，`scripts.test` 为 `node --test`）
  - `scripts/sync.sh`
  - `action.yml`
  - `bin/gitsync.mjs`
  - `tests/helpers.mjs`、`tests/sync.test.mjs`、`tests/cli.test.mjs`
  - `.github/workflows/ci.yml`
  - `README.md`

## ADDED Requirements

### Requirement: GitHub ↔ Gitee 双向收敛同步脚本
`scripts/sync.sh` SHALL 将 GitHub 源仓库与 Gitee 目标仓库的**分支（`refs/heads/*`）和标签（`refs/tags/*`）双向收敛一致**：任何一端的新增分支/标签同步到另一端；两端都有的分支若 SHA 不同则通过快进或自动合并收敛；**不传播删除、不复活已删除引用**；**绝不强制推送（push 时一律不加 `+`，不使用 `--mirror` 或 `--prune`）覆盖分支或标签**；SHALL NOT 推送或合并 `refs/pull/*`、`refs/gitsync/*` 等其他命名空间引用。

支持的输入环境变量：
- `GITEE_TOKEN`（必填）：Gitee 私人令牌（需勾选 `projects` 权限；未显式指定 `GITEE_OWNER`/`GITEE_AUTH_USER` 需调用 `/user` 自动识别用户名时需 `user_info` 权限，通常默认勾选）。
- `GITEE_OWNER`（可选）：Gitee 目标用户名或组织名；缺省取令牌对应账号的 `login`。当 `GITEE_OWNER` 或 `GITEE_AUTH_USER` 缺省或开启 `CREATE_IF_MISSING` 时需查询 `/user`，查询失败必须报错退出（同时指定 `GITEE_AUTH_USER` 与 `GITEE_OWNER` 可跳过 `/user` 查询）。
- `GITEE_REPO`（可选）：Gitee 目标仓库名；缺省取 `GITHUB_REPOSITORY` 中 `/` 后的仓库名（两者皆无时校验报错）。
- `GITEE_AUTH_USER`（可选）：Gitee HTTPS 认证用户名，默认取令牌查询到的 `login`（注意组织仓库推送时认证用户名仍须为个人 `login` 而非组织名；若显式提供了 `GITEE_AUTH_USER` 和 `GITEE_OWNER` 则无需调用 `/api/v5/user`）。
- `GITEE_BASE_URL`（可选，默认 `https://gitee.com`）：Gitee API 基础地址。
- `TARGET_URL`（可选，默认 `${GITEE_BASE_URL}/${GITEE_OWNER}/${GITEE_REPO}.git`）：Gitee git 推送远端地址（便于本地测试）。
- `CREATE_IF_MISSING`（可选，`true`/`false`，默认 `false`）：为 `true` 时若目标仓库不存在（GET 返回 404），仅当 `GITEE_OWNER` 等于令牌本人 `login` 时自动通过 `POST ${GITEE_BASE_URL}/api/v5/user/repos` 创建空仓库，否则报错并以非零码退出提示手动建仓。
- `SOURCE_URL`（可选，默认 `https://github.com/${GITHUB_REPOSITORY}.git`）与 `SOURCE_TOKEN`（可选，默认取 `GITHUB_TOKEN`）：GitHub 拉取与推送远端及凭证。
- `GITHUB_TOKEN`（GitHub Actions 内置 token）：用于向 GitHub 推送同步结果、`refs/gitsync/state` 快照以及调用 Issues API；私有仓库拉取亦使用它。
- `GITHUB_API_URL`（可选，默认 `https://api.github.com`）与 `STATE_REF`（可选，默认 `refs/gitsync/state`）：便于测试覆盖与自定义。

安全与通用执行规范：
- 所有账号与令牌 SHALL 通过临时 `GIT_ASKPASS` 脚本配合 `AUTH_USER` / `AUTH_PASS` 环境变量传递（脚本串行按端执行 git 操作时切换当前 `AUTH_USER`/`AUTH_PASS`），并设置 `GIT_TERMINAL_PROMPT=0` 防止挂起等待输入；脚本不得开启 `set -x`，令牌 SHALL NOT 出现在命令行参数、git 远端 URL、`.git/config` 或日志中。
- 临时 `GIT_ASKPASS` 脚本与临时 bare 工作目录 SHALL 通过 `trap` 在脚本退出（含异常退出）时可靠清理。
- JSON 解析与请求体构造统一使用 `node -e`（解析 JSON、生成 `JSON.stringify` 转义后的请求体），不依赖 `jq` 或 Python。
- 在临时 bare 仓库中将两端引用拉取到隔离命名空间避免相互覆盖：
  - GitHub（remote 名如 `gh`）：`+refs/heads/*:refs/remotes/gh/heads/*` 与 `+refs/tags/*:refs/remotes/gh/tags/*`，并**与状态快照合并到同一次 fetch**（用 `${STATE_REF}` 的命名空间通配符如 `+refs/gitsync/*:refs/gitsync/*`；因通配符无匹配时不报错，首次运行远端尚无快照也不会导致整次 fetch 失败），避免每轮多一次网络往返。
  - Gitee（remote 名如 `gitee`）：`+refs/heads/*:refs/remotes/gitee/heads/*` 与 `+refs/tags/*:refs/remotes/gitee/tags/*`
  - 读取分支与标签标识时使用 `git rev-parse <ref>` 的完整对象 OID（标签保留 annotated tag 对象本身而不解包为 commit，确保推送后两端标签对象 SHA 完全一致、不会反复触发同步）。
  - 推送时使用 `<oid>:refs/heads/<branch>` 或 `<oid>:refs/tags/<tag>`（均为非强制 fast-forward 推送）。
- 网络类失败（非 `non-fast-forward` 拒绝）的 fetch/push 最多重试 3 次（递增间隔如 3s、6s）；认证失败、权限不足、保护分支拒绝、仓库不存在等确定性失败重试也不会成功，SHALL 直接判为硬失败不再重试（避免每个引用空等 3+6 秒）；推送时若遇 `non-fast-forward`（说明同步期间对端又有新提交）SHALL NOT 强推或盲目重试，记录提示并跳过该引用留待下一轮收敛，不影响其他引用处理；认证失败、仓库不存在或保护分支拒绝推送则记入失败并在最后以非零码退出并输出排查建议。
- 只读 API 调用（Gitee 预检 `GET /api/v5/user`、目标仓库 `GET /api/v5/repos/<owner>/<repo>` 检查与默认分支查询、GitHub Issues 列表查询）SHALL 带**有界退避重试**：仅对 HTTP `429`、`5xx` 与 curl 网络错误（`RESP_CODE=000`，含 curl `28`/`35`/`56`）重试，首次调用后最多重试 3 次、间隔默认 15s/30s/60s（`GITSYNC_API_RETRY_DELAYS` 可覆盖）；`400`/`401`/`403`/`404` 等确定性结果 SHALL NOT 重试、立即按原错误信息失败（错误信息须包含 HTTP 状态码与权限/令牌指引）。本轮累计退避等待受 `GITSYNC_API_RETRY_BUDGET`（默认 120s）约束，达到上限即不再重试，避免多调用点叠加退避逼近 job 超时；重试耗尽时 SHALL 输出明确中文报错，指明是 Gitee 限流（429）/服务端故障（5xx）/网络不可达或超时（000），并保持快照不被污染（预检失败时不写 `STATE_REF`）。`POST` 等非只读调用不纳入该重试策略。
- 推送 SHALL 按 remote 合批：同一 remote 的多条引用（含状态快照 `${STATE_REF}`）合并为一次 `git push --porcelain` 非原子批量推送（逐条 refspec、不使用 `--atomic`、条目一律不加 `+`、不使用 `--mirror`/`--prune`），结果按 `--porcelain` 状态行逐引用解析（`=` 已是最新、`*` 新建、` ` 快进、`!` 拒绝），未收到状态行的引用 SHALL NOT 视为成功；合批 SHALL NOT 改变单引用判定结果（逐引用判定与单条推送一致，批量部分成功时成功引用照常生效、被拒绝引用按单引用规则处理）。
- 批量推送的失败分级：只有连接级失败（无任何状态行且不属于确定性拒因）才整批重试（≤3 次、递增退避）；有状态行的引用级失败不重试——`non-fast-forward`/`fetch first`/`already exists`/引用被并发改写等视为并发冲突，跳过本轮留待下一轮收敛；认证失败、保护分支拒绝等确定性拒绝立即判为硬失败；批量推送未确认成功的引用在写快照时 SHALL 沿用上一轮状态。状态快照的 refspec SHALL 与同一 remote 的业务引用共用同一次批量推送（当快照内容不依赖该批次的推送结果时），无法合并时退化为一次单引用推送。

双向分支同步算法（核心规则，必须严格按此实现）：
1. 读取 GitHub 远端 `STATE_REF`（fetch 到本地如 `refs/gitsync/prev-state`），解析纯文本快照 `state` 文件，每行格式为 `<branch|tag> <name> <prevGH:0|1> <prevG:0|1>`；若 `STATE_REF` 不存在或条目缺失，默认 `prevGH=0, prevG=0`（因此首次运行时所有单边现存分支/标签相对 `(0,0)` 都是“从无到有”，自动双向补齐）。
2. 遍历两端分支并集，记当前存在状态 `(inGH, inG)`（存在为 1 否则为 0）与快照状态 `(prevGH, prevG)`：
   - `in=(1,1)`（两端都有）：
     - 对象 OID 相同：已一致，无需操作。
     - `shaGH` 是 `shaG` 的祖先（`git merge-base --is-ancestor` 成立，Gitee 领先）：将 `shaG` 非强制推送到 GitHub `refs/heads/<name>`。
     - `shaG` 是 `shaGH` 的祖先（GitHub 领先）：将 `shaGH` 非强制推送到 Gitee `refs/heads/<name>`。
     - 互不为祖先（分叉）：先检查 `git merge-base <shaGH> <shaG>` 是否存在共同祖先（无共同祖先直接判为冲突，不强行合并无关历史）；有共同祖先则执行 `git merge-tree --write-tree <shaGH> <shaG>`：
       - 退出码为 0：取 stdout 第一行 tree OID，通过 `git commit-tree` 创建双父合并提交（父提交依次为 `<shaGH>`、`<shaG>`，message 如 `Merge branch '<name>' between GitHub and Gitee`，author/committer 固定为 `gitsync-bot`），再将该合并提交**分别非强制推送到 GitHub 和 Gitee**（因父提交包含两端当前最新 OID，正常情况下对两端均为快进）。
       - 退出码为 129（`merge-tree` 用法错误，典型原因是 Git < 2.38 不支持 `--write-tree`）：视为环境硬失败，记录错误信息并最终以非零码退出（SHALL 按退出码判定而非匹配 `usage:` 文本，避免 Git 输出本地化导致误判成内容冲突）。
       - 其余非 0 退出码（有代码冲突或无法自动合并）：**不向任何一端推送该分支**，将该分支加入本轮冲突列表。
   - `in=(1,0)`（仅 GitHub 有）：仅当 `prevGH=0`（GitHub 侧本次为“从无到有”新增）时将 `shaGH` 非强制推送到 Gitee；若 `prevGH=1`（GitHub 本来就有，只是 Gitee 侧刚删除了它）则**保持不动，绝不推回 Gitee**。
   - `in=(0,1)`（仅 Gitee 有）：仅当 `prevG=0`（Gitee 侧本次为“从无到有”新增）时将 `shaG` 非强制推送到 GitHub；若 `prevG=1`（GitHub 侧刚删除）则**保持不动，绝不推回 GitHub**。
   - `in=(0,0)`：两端均无，不写入新快照。
3. 遍历两端标签并集，删除/新增的存在状态判断规则与分支**完全一致**（同样只在“从无到有”时复制到对端、不传播删除不复活）；区别仅在于 `in=(1,1)` 且两端标签对象 OID 不同时：**绝不覆盖已有标签**，将该标签及两端 OID 记入冲突列表。
4. 写入新快照：本轮处理结束后，记录各引用在**本轮同步完成后预期的物理存在状态**（对 `(1,1)` 或未发生推送的条目记录当前实际 `(inGH, inG)`；对成功推送过去的条目将目标端标记为 1；至少一端为 1 的条目才写入）。若“从无到有”复制到对端的推送**未成功**（延迟或硬失败），该引用 SHALL 沿用上一轮快照状态（首次出现即仍为 `(0,0)`，不写入），以便下一轮继续按“从无到有”重试；绝不能记为 `(1,0)`/`(0,1)`——那会被下一轮误判为“对端已删除”从而永久不再同步。快照用 `git hash-object -w`、`git mktree`、`git commit-tree`（若旧 state commit 存在则以其为 parent）生成快照提交，非强制推送到 GitHub `${STATE_REF}`。向 `refs/gitsync/*` 推送不属于 `refs/heads/*` 或 `refs/tags/*`，不会触发 `push` 分支/标签工作流。

冲突告警与自动恢复闭环：
- 每轮结束后汇总分支冲突列表与标签不一致列表：
  - **存在冲突**：调用 GitHub Issues API（带 `Authorization: Bearer ${GITHUB_TOKEN}` 与 `Accept: application/vnd.github+json`）查询 `GET ${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/issues?state=open&per_page=100`，用 `node -e` 过滤 `title` 严格等于 `[GitSync] 同步冲突待处理` 且不含 `pull_request` 字段的 open issue：
    - 若已存在则 `PATCH .../issues/<number>` 更新 `body` 为最新冲突分支/标签清单及解决指引（人工在任意一端 merge/rebase 解决并 push 后，下一轮会自动合并收敛并关闭本 Issue）；若不存在则 `POST .../issues` 创建。
    - 若 `GITHUB_TOKEN` 为空无法调用 API，降级为打印完整冲突清单到日志。
    - 存在冲突时脚本最终以退出码 `1` 结束（触发 GitHub Actions 失败标红与邮件通知），但不影响本轮其他无冲突引用已完成同步的结果。
  - **无冲突**：若查询到上述标题的 open issue 则自动 `PATCH` 为 `{"state":"closed"}` 关闭；脚本正常以退出码 `0` 结束。

Gitee 默认分支对齐（尽力而为）：推送完成后，解析 GitHub 默认分支（`git ls-remote --symref` 解析 `HEAD`），若 Gitee 仓库 `default_branch` 与之不同，尝试 `PATCH ${GITEE_BASE_URL}/api/v5/repos/${GITEE_OWNER}/${GITEE_REPO}` 对齐；请求体 SHALL 同时包含 `name`（仓库名）与 `default_branch`——Gitee 要求 `name` 必填，缺失会返回 `400 {"messages":["name is missing"]}`（本地 Mock 服务亦须校验该必填字段，避免测试掩盖该回归）；失败仅输出警告，不影响任务退出状态。

#### Scenario: 首次双向补齐与单边提交收敛
- **WHEN** 首次运行（无快照），GitHub 有分支 `main` 与 `gh-only`，Gitee 已有分支 `gitee-only` 和标签 `v-gitee`；随后 Gitee 的 `main` 推送了新提交并运行同步
- **THEN** 首次运行后 `gh-only` 出现在 Gitee、`gitee-only` 出现在 GitHub，标签互相同步；Gitee 后续新提交在下一轮被非强制快进推回 GitHub，两端 `main` SHA 一致

#### Scenario: 分叉自动合并、幂等不循环
- **WHEN** GitHub 与 Gitee 的同一分支各自新增了不冲突的提交（历史分叉）并触发同步
- **THEN** 脚本生成包含两个父提交的无冲突 merge commit 并推送到 GitHub 和 Gitee，使两端分支 SHA 完全相同；紧接着再次运行脚本时不产生任何新的 push，两端 SHA 保持不变

#### Scenario: 代码冲突不覆盖、Issue 告警与解决后自动关闭
- **WHEN** 两端修改了同一文件同一行导致 merge 冲突，随后人工在 GitHub 拉取 Gitee 分支解决冲突并 push，再次触发同步
- **THEN** 冲突发生时两端原分支均不被修改，GitHub 创建（重复运行时更新而非重复新建）标题为 `[GitSync] 同步冲突待处理` 的 open issue，脚本退出码为 1；人工解决并同步成功后两端 SHA 一致，上述 Issue 被自动关闭，退出码为 0

#### Scenario: 不传播删除且不复活，两边都删才彻底清除
- **WHEN** 某分支在两端均已存在（快照记录为 `(1,1)`），用户在 Gitee 删除该分支（GitHub 保留）
- **THEN** 下一轮同步既不删除 GitHub 的分支，也不把它推回 Gitee；再次运行多轮仍保持 Gitee 无此分支（不复活）。此后用户在 GitHub 也手动删除该分支时，两端均不存在该分支，快照记录被清除；若之后某端重新新建同名分支，作为“从无到有”再次正常同步到另一端

#### Scenario: 同名标签指向不同提交不强推
- **WHEN** 两端存在同名标签但指向不同对象
- **THEN** 不强制覆盖任何一端标签，将其记入冲突 Issue 告警列表

#### Scenario: 推送失败不污染状态，恢复后下一轮自动补齐
- **WHEN** GitHub 新增分支 `main`（快照中从未出现），首次复制到 Gitee 的推送被远端拒绝（如保护分支/权限拦截），随后解除拦截再次运行同步
- **THEN** 首轮记入硬失败并以非零码退出，但该分支 SHALL NOT 在本轮快照中留下“Gitee 已删除”的记录（沿用上一轮状态，首次出现即不写入）；下一轮仍按“从无到有”重新推送，解除拦截后成功同步到 Gitee、两端 SHA 一致

#### Scenario: 凭证缺失、建仓越界与保护分支拒绝
- **WHEN** `GITEE_TOKEN` 为空，或 `CREATE_IF_MISSING=true` 时目标属主非令牌本人且仓库不存在，或 GitHub 保护分支拒绝 `GITHUB_TOKEN` 直接 push
- **THEN** 脚本不泄露令牌，输出对应可读排查提示（含保护分支需放行 GitHub Actions / bot 的说明），清理临时文件并以非零码退出

### Requirement: 可复用复合 Action 与双向触发工作流规范
根目录 `action.yml` SHALL 声明为 `using: composite` 的 Action，暴露 `gitee-token`（必填）、`gitee-owner`、`gitee-repo`、`create-if-missing` 输入参数，映射为环境变量（同时传入 `GITHUB_TOKEN` 默认取 `github.token`）并执行 `bash "$GITHUB_ACTION_PATH/scripts/sync.sh"`。所有面向用户生成或提供的同步 workflow 必须满足：
- 触发事件：
  - `push`（`branches: ['**']`、`tags: ['**']`，监听 GitHub 分支/标签推送；状态快照写在 `refs/gitsync/state` 非分支命名空间，且同步回推 GitHub 使用 `GITHUB_TOKEN`，形成防循环双保险）
  - `workflow_dispatch`（支持手动立即触发双向同步）
- 默认不配置 `schedule` 定时触发（Gitee → GitHub 方向的收敛靠 Gitee 侧也有 push 触发，或由用户自行在 workflow 中启用 `schedule`，例如 `- cron: '*/30 * * * *'`）；`schedule` 仅在默认分支生效，且 GitHub 对定时任务有排队延迟与 60 天不活跃自动暂停的限制。
- 权限：`permissions` 声明 `contents: write`（向 GitHub 推送快进/合并结果与状态快照）与 `issues: write`（创建/更新/关闭冲突 Issue）。
- 并发控制：`concurrency` 按仓库分组（如 `gitsync-${{ github.repository }}`）且 `cancel-in-progress: false`，保证任务串行执行。
- 不引用 `actions/checkout` 或任何第三方 Action，直接运行 `bash` 内联同步脚本，通过 `env` 传入 `GITEE_TOKEN: ${{ secrets.GITEE_TOKEN }}`、`GITHUB_TOKEN: ${{ github.token }}` 与可选配置。

#### Scenario: 定时与事件触发串行收敛且无循环触发
- **WHEN** GitHub 发生 push 触发工作流并执行同步，工作流通过 `GITHUB_TOKEN` 向 GitHub 分支和 `refs/gitsync/state` 推送了提交
- **THEN** 不会引起同步工作流的递归无限触发（`GITHUB_TOKEN` 推送不触发新 `push` 工作流 + 自定义 ref 不匹配分支过滤 + SHA 一致幂等跳过），并发触发按队列串行执行

### Requirement: 一键初始化 CLI
提供 `bin/gitsync.mjs`（Node.js >= 18，零三方 npm 依赖，仅使用 Node 内置模块），提供 `gitsync init` 命令（兼容 `node bin/gitsync.mjs init`）：
- 参数：`--dir <路径>`（默认当前工作目录）、`--gitee-owner <名>`、`--gitee-repo <名>`、`--create-if-missing`、`--token <令牌>`、`--force`（覆盖已存在的目标 workflow）、`--help`；交互终端下可通过 `node:readline/promises` 确认覆盖与敏感输入。
- 前置校验：目标目录必须是 Git 工作区（通过 `git -C <dir> rev-parse --git-dir` 验证），否则打印错误并以非零码退出。
- 生成自包含双向 workflow：在 `<dir>/.github/workflows/gitsync.yml` 写入符合上述“双向触发工作流规范”的 YAML（触发为 `push` 全分支/标签 + `workflow_dispatch`，默认不配置 `schedule`；含 `contents: write`、`issues: write`、并发锁），将 `scripts/sync.sh` 原文内联进 `run: |` 块（非空行统一缩进 10 个空格，空行保持为空行或缩进空格但不得破坏块标量结构），无需 checkout 本仓库即可独立运行。
- 防覆盖保护：若目标 workflow 文件已存在且未传 `--force`，交互终端询问确认，非交互终端报错退出并提示使用 `--force`，绝不静默覆盖。
- Secret 配置引导：
  - 检测 `gh` CLI 是否存在且 `gh auth status` 已登录；可用时若已传 `--token` 则直接通过 stdin 执行 `gh secret set GITEE_TOKEN --repo <owner/repo>`（令牌不走命令行参数），未传时交互确认后引导写入。
  - 若 `gh` 不可用或跳过自动写入，打印 Gitee 私人令牌创建页 `https://gitee.com/profile/personal_access_tokens`（提示勾选 `projects` 权限）与目标 GitHub 仓库新增 Secret 页 `https://github.com/<owner>/<repo>/settings/secrets/actions/new`（Secret 名固定 `GITEE_TOKEN`），并提醒将本工作流合入**默认分支**（若自行启用 `schedule`，定时任务也仅在默认分支生效）。`owner/repo` 优先从 `git remote get-url origin` 解析。

#### Scenario: 一键生成双向自包含工作流
- **WHEN** 用户在 Git 仓库目录执行 `node <项目路径>/bin/gitsync.mjs init --gitee-owner mygitee`（非交互环境自动采用合理默认不挂起）
- **THEN** 生成 `.github/workflows/gitsync.yml`，内联脚本与 `scripts/sync.sh` 原文一致，触发器为 `push` 全分支/标签 + `workflow_dispatch`（默认不含 `schedule`）、`contents: write` 与 `issues: write` 权限，并输出 `GITEE_TOKEN` 配置指引

#### Scenario: 保护已有工作流与非 Git 目录
- **WHEN** 目标 workflow 已存在且未传 `--force`（非交互环境），或 `--dir` 指向非 Git 目录
- **THEN** CLI 不创建/不修改 workflow 文件，输出清晰错误并以非零码退出

### Requirement: 离线测试与使用文档
- 使用 Node 内置 `node --test` 编写全部测试（零三方测试框架），测试过程不访问外网 GitHub 或 Gitee，不需要真实令牌：
  - `tests/helpers.mjs`：提供临时目录创建/清理、本地 git 仓库与 bare 仓库 fixture 构造、基于 `node:http` 的本地 Mock 服务（同时挂载 Gitee API `/api/v5/user`、`/api/v5/repos/...` 与 GitHub Issues API `/repos/:owner/:repo/issues` 的 GET/POST/PATCH 内存态存储，支持断言 Issue 创建/更新/关闭次数与状态，以及可控故障模拟）；提供 Git Bash 路径解析函数——通过 `git --exec-path` 向上推导 Git 安装目录下的 `bin/bash.exe`（兼容 Windows 上 `bash` 指向 WSL 的情况），失败再回退常见安装路径或系统 `bash`。
  - `tests/sync.test.mjs`：构造本地源/目标 bare 仓库作为 `SOURCE_URL` 与 `TARGET_URL`，API 环境变量指向本地 Mock 服务，端到端运行 `scripts/sync.sh`，完整覆盖 spec 中全部同步脚本场景（首次双向补齐、双向快进、分叉无冲突自动合并 + 二次运行幂等零 push、分叉冲突不覆盖 + Issue 创建/重复运行更新/解决后自动关闭与退出码切换、单边删除不传播不复活 + 双删后清除 + 重建再同步、同名标签冲突不强推、`CREATE_IF_MISSING` 与属主限制、`GITEE_OWNER`/`GITEE_AUTH_USER` 解析、日志与 `.git/config` 无令牌、临时目录清理）。
  - `tests/cli.test.mjs`：验证 `init` 生成 workflow 的 `run` 块提取脚本与 `scripts/sync.sh` 一致、触发为 `push` + `workflow_dispatch` 且默认不含 `schedule`/`cron`、含 `contents: write`/`issues: write`、防覆盖与 `--force`、非 Git 目录报错、`--help` 正常退出。
- 新增 `.github/workflows/ci.yml`：在 `push`/`pull_request` 时于 `ubuntu-latest` 运行 `npm test`（`permissions: contents: read` 即可运行测试）。
- 编写中文 `README.md`：涵盖双向工作原理说明（触发路径与延迟预期：GitHub→Gitee 通常 1 分钟内，Gitee→GitHub 默认靠手动 Run workflow 或自行启用 `schedule`）、快速上手（CLI 与手动复合 Action 两种方式）、参数与权限说明表（为何需要 `contents: write`/`issues: write`、Gitee 令牌 `projects` 权限）、重要注意事项：
  - 冲突处理流程（收到 `[GitSync] 同步冲突待处理` Issue 后如何在本地 `git pull` 两端合并解决并 push，解决后 Issue 自动关闭）。
  - 删除规则（单端删除不会同步到对端也不会复活，彻底删除需在两端各自删除）。
  - 定时触发说明：默认不配置 `schedule`，需定时可在 workflow 中自行启用；启用后受 GitHub 官方限制（仅默认分支生效；定时任务可能有数分钟排队延迟；公开仓库 60 天无活动会自动暂停定时工作流，需在 Actions 页重新启用；手动 `workflow_dispatch` 随时可用）。
  - GitHub 分支保护规则（若 `main` 开启保护禁止直接 push 或要求 PR，`GITHUB_TOKEN` 推送会被拒，需在保护规则中允许 GitHub Actions/bot 或调整规则）。
  - 只同步分支与标签，不同步 PR/Issue 等业务数据，不回推 `refs/pull/*`。

#### Scenario: 本地离线运行测试全部通过
- **WHEN** 在 Windows 本机（PATH 中 `bash` 为 WSL）或 Linux CI 的项目根目录执行 `npm test`
- **THEN** 所有测试无需外网即可通过，Windows 下正确调用 Git for Windows 的 `bash.exe` 执行同步脚本测试

## MODIFIED Requirements
（无）

## REMOVED Requirements
- Requirement: GitHub → Gitee 单向全量镜像（含 `--prune` 强推覆盖、删除传播、`contents: read` 只读权限）
  **Reason**: 用户明确将项目需求从单向镜像改为双向同步，单向强推镜像会导致双向历史分叉时互相覆盖丢失提交。
  **Migration**: 核心逻辑替换为 `git merge-tree` 双向收敛合并；权限升级为 `contents: write` + `issues: write`；删除处理替换为 4 状态“不传播删除且不复活”状态机；workflow 触发改为 `push` + `workflow_dispatch`（默认不配置定时轮询）。原规格文件 `.trae/specs/sync-github-to-gitee/spec.md` 已原地更新为本双向版本。
