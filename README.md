# GitSync — GitHub ↔ Gitee 双向同步

让代码在 **GitHub** 和 **Gitee** 之间自动双向同步：任意一端推送的分支、标签更新，都能自动收敛到另一端。全程运行在 GitHub Actions 云端，**不需要公网服务器、不需要本地电脑常开、零第三方 npm 依赖、不依赖任何第三方 Action（连 `actions/checkout` 都不用）**。

---

## 工作原理

```text
  GitHub push ──(即时触发 Actions)──┐
                                   ├──► GitHub Actions 运行同步脚本
  手动触发 Run workflow ─────────────┘      1. 拉取两端分支与标签到临时仓库（隔离命名空间）
                                           2. 读取上次同步快照 refs/gitsync/state
                                           3. 逐引用收敛：一致跳过 / 快进 / merge-tree 自动合并
                                           4. 非强制推送回两端（并发冲突留待下轮，绝不强推覆盖）
                                           5. 冲突时创建/更新 GitHub Issue；无冲突自动关闭
                                           6. 写入新快照并尽力对齐 Gitee 默认分支
```

- **GitHub → Gitee 延迟**：GitHub `push` 后立即触发，通常 **1 分钟内**到达 Gitee。
- **Gitee → GitHub 延迟**：Gitee 侧更新默认**不会自动发现**——生成的 workflow 不配置定时触发，需在 Actions 页面点 **Run workflow** 手动触发；若需要定时收敛，可在 workflow 中自行添加 `schedule`（例如 `- cron: '*/30 * * * *'`，注意 GitHub 定时任务在高峰期可能额外延迟数分钟）。
- **防循环双保险**：
  1. 同步回推 GitHub 使用 Actions 内置的 `GITHUB_TOKEN`，按 GitHub 官方机制不会因此再次触发 `push` 工作流；
  2. 同步逻辑本身幂等：每次先比较两端引用 SHA，已一致则不做任何 `push`（快照内容未变也不重写），收敛后自然停止。

---

## 同步规则速览

| 场景 | 行为 |
| --- | --- |
| 任一端**新增**分支 / 标签（相对上次快照“从无到有”） | 自动复制到另一端 |
| 两端都有分支，单边有新提交（可快进） | 直接快进推送到落后的一端 |
| 两端都有分支，**历史分叉**且无代码冲突 | 用 `git merge-tree` 生成双父合并提交，同时推回两端，两端 SHA 最终一致 |
| 两端都有分支，**历史分叉且有代码冲突**（或无共同祖先） | **不覆盖任何一端**，创建/更新 `[GitSync] 同步冲突待处理` Issue 并将本次工作流标红；其他无冲突分支照常同步 |
| 同名**标签**指向不同提交 | **绝不覆盖已有标签**，记入冲突 Issue 提醒处理 |
| 推送被**拒绝**（保护分支 / 权限不足 / 仓库不存在） | 该引用记为硬失败并把本次工作流标红；**不会**留下“对端已删除”的错误状态，恢复权限后下一轮自动补齐（此类确定性失败不重试，避免空等） |
| **一端删除了**分支 / 标签 | **不传播删除**：对端保留，且**不会推回已删除的那一端复活**（见下方详细说明） |
| 推送 `refs/pull/*`、`refs/gitsync/*` 等特殊引用 | 不同步（只处理 `refs/heads/*` 与 `refs/tags/*`）；PR、Issue、Release、Wiki 也不在本工具同步范围内 |

### 关于“不传播删除且不复活”

删除在双向同步里有歧义（分不清是“对端新建了”还是“本端删了”），本工具采用保守且直觉的规则，通过存在 GitHub 隐藏引用 `refs/gitsync/state` 中的上次同步快照（纯文本，不在分支列表显示）来区分：

1. 假设分支 `feature` 在两端都有。你在 **Gitee** 删除了它。
2. 下一轮同步后：**GitHub 上仍保留 `feature`，Gitee 也不会被重新推回 `feature`**。无论后续跑多少轮，都会一直保持这个状态（不会复活）。
3. 如果你希望**彻底删除**该分支：请在 **GitHub 和 Gitee 两端各自删除**。两端都没有了以后，快照记录自动清除。
4. 之后如果任意一端**重新新建**同名分支或标签，会作为全新引用再次正常同步到另一端。

---

## 快速上手

### 准备：申请 Gitee 私人令牌

打开 <https://gitee.com/profile/personal_access_tokens> 创建一个私人令牌：

- **必需权限**：勾选 **`projects`**（仓库读写）。
- **自动识别用户名**：若想让工具自动识别你的 Gitee 用户名（不填 `gitee-owner`），请确保 **`user_info`** 已勾选（Gitee 默认勾选）。
- 妥善保存令牌字符串。

### 方式一：CLI 一键初始化（推荐）

在本地任意位置拿到本项目代码后，在你的目标 Git 仓库目录执行（或将 `<本仓库路径>` 替换为实际路径）：

```bash
node <本仓库路径>/bin/gitsync.mjs init
```

也可以在本项目中执行 `npm link` 后直接使用全局命令 `gitsync init`。

#### CLI 参数

| 参数 | 说明 |
| --- | --- |
| `--dir <路径>` | 目标本地 Git 仓库目录（默认当前目录，必须是 Git 工作区） |
| `--gitee-owner <名>` | Gitee 用户名或组织名（默认：令牌所属 Gitee 用户名 `login`） |
| `--gitee-repo <名>` | Gitee 仓库名（默认：与 GitHub 仓库同名） |
| `--create-if-missing` | 开启后若个人名下 Gitee 仓库不存在则自动通过 API 创建（仅支持个人命名空间） |
| `--token <令牌>` | 直接传入 Gitee 私人令牌，在检测到 `gh` 已登录时自动写入 GitHub Secret（通过 stdin 传输，不进入命令行参数） |
| `--force` | 覆盖已存在的 `.github/workflows/gitsync.yml`（不加此参数绝不会静默覆盖已有文件） |
| `--help` | 查看帮助 |

#### 配置 Secret（全程只需一个 Secret：`GITEE_TOKEN`）

- 若本机安装并登录了 GitHub CLI（`gh auth status` 通过）：
  - 传了 `--token`：自动通过 `gh secret set GITEE_TOKEN --repo <owner/repo>` 从 stdin 写入。
  - 交互终端未传 `--token`：会询问你是否现在写入。
- 若 `gh` 不可用或选择跳过：CLI 会打印两个直链，手动添加即可：
  1. Gitee 令牌创建页：`https://gitee.com/profile/personal_access_tokens`
  2. 目标仓库 GitHub Secrets 新增页：`https://github.com/<OWNER>/<REPO>/settings/secrets/actions/new`（Secret 名称固定填 **`GITEE_TOKEN`**）

#### 提交并推送工作流

```bash
git add .github/workflows/gitsync.yml
git commit -m "chore: add GitSync bidirectional sync"
git push
```

> **注意**：`.github/workflows/gitsync.yml` 必须合入仓库的**默认分支**（如 `main`）才会生效（若后续自行启用 `schedule` 定时任务，同样只从默认分支读取）。推送后也可立即去 GitHub 仓库 **Actions → GitSync (GitHub <-> Gitee) → Run workflow** 手动执行第一次同步。

### 方式二：手动在仓库中添加 Workflow

#### 2A. 引用复合 Action（`uses:`）

将本仓库推送到你的 GitHub（例如 `yourname/GitSync`），然后在目标仓库创建 `.github/workflows/gitsync.yml`：

```yaml
name: GitSync (GitHub <-> Gitee)

on:
  push:
    branches: ['**']
    tags: ['**']
  workflow_dispatch:

permissions:
  contents: write
  issues: write

concurrency:
  group: gitsync-${{ github.repository }}
  cancel-in-progress: false

jobs:
  sync:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Bidirectional Sync
        uses: yourname/GitSync@main   # 替换为你托管本项目的仓库与分支/标签
        with:
          gitee-token: ${{ secrets.GITEE_TOKEN }}
          # gitee-owner: 'my-gitee-name'   # 可选，默认取令牌所属用户名
          # gitee-repo: 'my-repo'          # 可选，默认与 GitHub 仓库同名
          # create-if-missing: 'false'     # 可选，'true' 时自动创建个人缺失仓库
```

#### 2B. 复制完全自包含的 Workflow（不依赖外部 Action 仓库）

直接用 CLI 在任意本地 Git 仓库生成一次 `.github/workflows/gitsync.yml`，把该文件复制到目标仓库提交即可。它把 `scripts/sync.sh` 原文内联在 `run: |` 中，运行时不拉取任何外部仓库、不执行 `actions/checkout`。

---

## 参数与环境变量说明

复合 Action 输入参数（`inputs`）：

| 输入参数 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `gitee-token` | 是 | — | Gitee 私人令牌（映射为环境变量 `GITEE_TOKEN`） |
| `gitee-owner` | 否 | 令牌所属 `login` | Gitee 目标用户名或组织名 |
| `gitee-repo` | 否 | GitHub 仓库名 | Gitee 目标仓库名 |
| `create-if-missing` | 否 | `'false'` | 为 `'true'` 时个人名下缺失仓库自动建仓 |

脚本 `scripts/sync.sh` 支持的完整环境变量（可直接本地或 CI 运行脚本）：

| 环境变量 | 说明 |
| --- | --- |
| `GITEE_TOKEN` | Gitee 私人令牌（`projects` 权限；自动查用户名需 `user_info`） |
| `GITEE_OWNER` | Gitee 目标属主（用户或组织名），缺省取令牌 `login` |
| `GITEE_REPO` | Gitee 目标仓库名，缺省取 `GITHUB_REPOSITORY` 中 `/` 后的部分 |
| `GITEE_AUTH_USER` | Gitee HTTPS 推送认证用户名，默认取令牌 `login`（组织仓库推送时认证用户仍是个人 login 而非组织名） |
| `GITEE_BASE_URL` | Gitee API 基础地址，默认 `https://gitee.com` |
| `TARGET_URL` | 自定义 Gitee git 推送远端地址，默认 `${GITEE_BASE_URL}/${GITEE_OWNER}/${GITEE_REPO}.git` |
| `CREATE_IF_MISSING` | `true` 时自动创建缺失的个人仓库（组织名空间下缺失仓库报错提示手动创建） |
| `SOURCE_URL` | GitHub 源仓库地址，默认 `https://github.com/${GITHUB_REPOSITORY}.git` |
| `SOURCE_TOKEN` | 拉取/推送 GitHub 的令牌，默认取 `GITHUB_TOKEN`（用于私有仓库） |
| `GITHUB_TOKEN` | GitHub 内置 Token，用于推送 GitHub、读写 `refs/gitsync/state`、调用 Issues API |
| `GITHUB_API_URL` | GitHub REST API 地址，默认 `https://api.github.com` |
| `STATE_REF` | 快照存储的自定义引用名，默认 `refs/gitsync/state` |

---

## 权限与安全设计

1. **最小且明确的工作流权限**：
   - `contents: write`：用于将合并/快进提交推回 GitHub，以及维护隐藏快照 `refs/gitsync/state`（同步 Gitee 用的是你的 `GITEE_TOKEN`，不依赖 `GITHUB_TOKEN` 写 Gitee）。
   - `issues: write`：用于创建、更新、自动关闭冲突提醒 Issue。
   - 复合 Action 使用者需在调用工作流中声明上述两个权限（方式一 CLI 生成的文件已自带）。
2. **令牌零落盘、零入参、零泄露**：
   - 所有 HTTPS 认证通过临时 `GIT_ASKPASS` 脚本读取 `AUTH_USER`/`AUTH_PASS` 环境变量完成，并设置 `GIT_TERMINAL_PROMPT=0` 与 `credential.helper=`，不会写入远端 URL、`.git/config`，也不会出现在 `git push` 命令行参数里。
   - 所有 API 请求头/query 通过权限受限的临时 `curl` 配置文件传入，脚本不开启 `set -x`，捕获的错误输出会对令牌做脱敏（`***`）替换。
   - 脚本退出（含异常）通过 `trap` 强制清理整个临时目录。
3. **绝不强推覆盖**：所有对分支与标签的 `git push` 均不带 `+`、不使用 `--mirror` 或 `--prune`，不会删除远端任何引用；若推送瞬间对端恰好有新提交导致 `non-fast-forward`，本轮跳过该引用并留给下一轮自动收敛，不影响其他分支。

---

## 重要注意事项

### 1. GitHub 分支保护规则（Branch Protection / Rulesets）

如果 GitHub 的 `main` 分支配置了**禁止直接 push、必须通过 PR 合并**或**要求签名提交**等规则，`GITHUB_TOKEN` 直接推送快进/合并提交会被拒绝（脚本报非零退出并在日志给出提示）。

解决办法（任选其一）：
- 在 GitHub 仓库 **Settings → Rules → Rulesets**（或 Branches）的规则中，将 **GitHub Actions**（或相应 bot）加入 **Bypass list（绕过名单）**，允许其直接推送同步提交；
- 或放宽对直接推送的限制；
- 同时确认 `GITHUB_TOKEN` 工作流权限为 Read and write（本工具工作流已在 YAML 显式声明 `permissions`）。

Gitee 目标分支同理：如果 Gitee 开启了保护分支导致推送被拒，需在 Gitee 仓库管理页调整保护分支规则或允许令牌对应用户推送。

### 2. 定时触发（默认关闭，需自行启用）

生成的 workflow 默认只含 `push`（全分支/标签）与 `workflow_dispatch`，不配置定时触发。需要定时收敛 Gitee 侧更新时，可在 workflow 中自行加回 `schedule`；启用后受 GitHub 官方限制：

- **仅在默认分支生效**：workflow 文件必须存在于默认分支上，`schedule` 才会按点触发。
- **可能有排队延迟**：GitHub Actions 定时任务不保证严格准点，但同步结果幂等，晚跑或连跑都不会出错。
- **长期不活跃可能暂停**：公开仓库连续 60 天没有任何仓库活动（push 等）时，GitHub 会自动暂停 `schedule` 工作流，需要到 Actions 页面手动重新启用；私有仓库或活跃仓库不受明显影响。
- **随时手动执行**：任何情况下都可以在 **Actions → GitSync (GitHub <-> Gitee) → Run workflow** 立即触发一次完整双向同步（`workflow_dispatch`）。

### 3. 冲突处理操作指引

当收到 `[GitSync] 同步冲突待处理` Issue（或 Actions 失败通知）时：

```bash
# 1. 本地拉取 GitHub 最新代码（假设 GitHub 远端名为 origin）
git fetch origin

# 2. 添加 Gitee 远端（若还没添加）并拉取
git remote add gitee https://gitee.com/<GITEE_OWNER>/<GITEE_REPO>.git
git fetch gitee

# 3. 把另一端分支合进来（以 main 为例）
git checkout main
git pull origin main
git merge gitee/main
# 解决提示冲突的文件后：
git add <冲突文件>
git commit

# 4. 推回任意一端（两端都会自动收敛）
git push origin main
```

推送后下一轮同步自动完成另一端收敛，并**自动关闭**该冲突 Issue。

如果是**同名标签冲突**：因为工具不会覆盖已有标签，请先确认哪个标签指向正确——在错误的平台删除或修正该标签（若两端已无该标签快照记录会自动收敛；若需对齐标签名，建议新建一个版本号标签推送），再在另一端补齐。

---

## 本地开发与测试

要求：Node.js >= 18、Git、Bash（Windows 上需安装 Git for Windows，测试会自动定位其 `bin/bash.exe`，不会误调系统 WSL 的 `bash.exe`）。

```bash
npm test
```

测试特性：
- 使用 Node 内置 `node --test`，**零三方测试框架、零 npm 依赖**。
- **完全离线**：内置本地 `node:http` Mock 服务模拟 Gitee API 与 GitHub Issues API，配合本地临时 bare 仓库运行真实 `scripts/sync.sh`。
- 覆盖：首次双向补齐、annotated tag 保留、快进与幂等、分叉自动合并与二次幂等不循环、冲突不覆盖与 Issue 全生命周期闭环、删除不传播不复活与双删重建、标签不强推、`CREATE_IF_MISSING` 范围限制、组织属主与认证用户名分离、令牌防泄露与临时目录清理、保护分支拒绝非零退出等。
- 本仓库自带 `.github/workflows/ci.yml`，推送/PR 时在 `ubuntu-latest` 自动执行 `npm test`。

项目结构：

```text
.
├── action.yml                 # 复合 Action 定义
├── package.json               # 零依赖包定义（gitsync 命令入口）
├── bin/
│   └── gitsync.mjs            # init 一键初始化 CLI
├── scripts/
│   └── sync.sh                # 核心双向收敛同步脚本
├── tests/
│   ├── helpers.mjs            # Git Bash 定位、git fixture、Mock API 服务
│   ├── sync.test.mjs          # 同步脚本离线端到端测试
│   └── cli.test.mjs           # CLI 离线测试
└── .github/workflows/
    └── ci.yml                 # 本项目自测 CI
```

## 常见问题（FAQ）

- **Q：Gitee 首次同步后网页默认显示的分支不是 GitHub 的 `main`？**
  A：脚本同步结束后会自动尝试把 Gitee `default_branch` 对齐为 GitHub 默认分支。如果日志出现“对齐 Gitee 默认分支失败”警告，通常是令牌权限不足或 Gitee 接口限制，不影响分支代码同步，可在 Gitee 仓库「管理 → 仓库设置」手动改一次默认分支。
- **Q：为什么 `create-if-missing` 在组织仓库上报错？**
  A：Gitee 个人仓库与组织仓库的建仓 API 不同。为避免误建和权限混乱，自动建仓只允许建在令牌所属个人账号名下；组织仓库请先在 Gitee 网页手动创建同名空仓库再运行同步。
- **Q：为什么不把 PR、Issue 也同步过去？**
  A：本项目专注于代码分支与标签的双向收敛。Gitee 与 GitHub 的 PR/Issue 编号、评论体系无法通过 git push 映射，强行同步容易制造垃圾数据。
