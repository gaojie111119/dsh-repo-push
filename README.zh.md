# dsh-repo-push

[DSH](https://github.com/deepseek-ai/deepseek-harness) 宿主插件：让 agent 在 **`workspace-write`** 会话里照常
**在宿主进程里提交并推送 git 仓库**。注册原生工具 `repo_push` 与 `repo_sync`；典型用途是 agent 自己维护的文档 / 知识库仓库，
以及需要宿主进程完成的 git 传输（clone / fetch / pull / ls-remote / remote / submodule / archive / lfs）。

[English](README.md)

## 为什么需要它

Windows 下 DSH 用「受限令牌 + Low 完整性 + write-restricted SID」隔离子进程。受限进程**无法为子进程创建管道
stdio**（命名管道 client 端拿不到 restricting SID 授权），而 git 的远端传输——`ssh.exe`、`git-remote-https`、
`git-receive-pack`——全部靠管道：

```
error: cannot create standard input pipe for ...\System32\OpenSSH\ssh.exe: Permission denied
fatal: unable to fork
```

这与 SSH、认证、远端无关：换 `https://` 报的是 `cannot create standard input pipe for remote-https`。
本地 `add` / `commit` 不受影响，只有跨进程的网络传输会挂。

本插件把 `add → commit → push` 搬进 DSH **宿主进程**（宿主本来就要 spawn MCP 服务器与原生 worker），
会话保持沙箱，推送不再需要审批。

## 安装

```bash
dsh plugin --profile <profile> add dsh-repo-push
```

本地开发（源码方式）：

```bash
dsh plugin --profile <profile> add "$DSH_HOME/tools/dsh-repo-push"
# 链接安装的 ESM 不热重载：改完 lib/* 需 disable/enable 该行（或重启 DSH）
```

插件是一个 bundle 补丁，只插入一行（`id: repo-push`）。

## 配置

```yaml
- id: repo-push
  name: dsh-repo-push
  config:
    repos:
      - C:/Users/me/notes       # 允许推送的仓库根，可多个
      - C:/Users/me/handbook
    defaultRepo: C:/Users/me/notes
    remotes: [origin, github]   # github 是只读镜像
    remote: origin
    allowPush: true
    allowDefaultRepo: false
    fetchRoots: []             # 非白名单仓库额外允许 fetch/pull 的根
    trustedRepos: []           # 额外视为受信（可执行其 hooks/本地配置）的仓库根
    timeoutMs: 120000
    gitPath: git
```

| 键 | 类型 | 默认 | 含义 |
| --- | --- | --- | --- |
| `repos` | `string[]` | `[]` | 允许推送的仓库根白名单。绝对路径原样使用；**相对路径按会话工作区解析**，且只在该子目录存在时生效；`~` 展开为用户目录。为空时只允许当前会话工作区；**没列出的都禁止**。 |
| `patterns` | `string[]` | `[]` | 额外授权的 glob 模式（见下文）。相对模式比对**相对会话工作区**的路径，绝对模式比对绝对路径。**只负责授权**，不参与默认仓库选择。 |
| `defaultRepo` | `string` | `""` | 调用未给 `repo` 时用的仓库；仅在 `allowDefaultRepo: true` 时生效。 |
| `remotes` | `string[]` | `['origin']` | 调用可选的远端名白名单。每个名字必须匹配 `^(?!-)[A-Za-z0-9._-]+$`；空项丢弃、重复项去重。`remote` 必须在其中。 |
| `remote` | `string` | `origin` | 调用默认使用的远端；必须在 `remotes` 中，且仓库里已经存在。 |
| `sync` | `'none' \| 'ff-only' \| 'rebase'` | `'ff-only'` | 推送前先 fetch 并与远端对齐（见下文）。 |
| `allowPush` | `boolean` | `true` | 设为 `false` 则只提交不推送。 |
| `allowDefaultRepo` | `boolean` | `false` | `false` 时每次调用都必须给 `repo`；设 `true` 才允许回落到 `defaultRepo` / 会话工作区。 |
| `fetchRoots` | `string[]` | `[]` | 非白名单仓库额外允许 `repo_sync` 传输操作的根；会话工作区始终允许传输。 |
| `trustedRepos` | `string[]` | `[]` | 额外视为受信、允许执行仓库自身 hooks/本地配置命令的根。`repos`/`patterns` 内仓库默认受信；新 clone 的非白名单仓库默认不可信。 |
| `timeoutMs` | `number` | `120000` | 单条 git 命令超时；`repo_sync` 用它作为提升为后台 job 前的前台等待上限。 |
| `gitPath` | `string` | `git` | git 可执行文件路径或命令名。 |

配置有错**不会**阻塞宿主加载：插件照常注册，调用时返回 `invalid-config` 并列出具体问题。

`remote` 必须出现在 `remotes` 里。如果之前把 `remote` 配成了 `origin` 以外的名字，请把它一并写进
`remotes`（例如 `remotes: [github]`），否则每次调用都会返回 `invalid-config`。

### 白名单就是安全边界

`repos` 决定工具能碰哪些仓库——**没列出的仓库一律拒绝**。调用里的 `repo`（或解析出的默认值）
会先解析符号链接，必须落在某个配置根内，否则返回 `invalid-args`。远端名同样走白名单：
`remote` 必须是 `remotes` 之一。**两个清单都要收紧**。

### 一份配置服务多个工作区

相对路径在每次调用时按会话工作区解析，且**只有当前工作区里确实存在这个子目录时才生效**。这样能适配
“每个工作区把文档仓放在不同位置”的布局：

```yaml
repos:
  - docs/team-notes   # 文档仓放在 docs/ 下的工作区命中它
  - team-notes        # 放在工作区根目录的工作区命中它
```

只有设了 `allowDefaultRepo: true`，调用才允许省略 `repo`，解析顺序是：`defaultRepo` → **唯一**可用根 → 包含会话工作区的那个根。默认 `false` 时，不给 `repo` 一律拒绝——工具不会自己挑仓库。若还剩多个候选、
且都不包含工作区，调用直接报错，要求显式传 `repo`——**绝不猜**，猜错就会推到别人的仓。

> 同一个仓库的多份检出（例如同一文档仓在两个工作区各检出一次）如果都列进白名单，两处都能推。
> 约定只在一处改并推送，另一处 `pull` 对齐；两边各改必分叉。

### 按目录名匹配

多个工作区里文档仓的目录名不一致时，用 pattern 可以省掉每个工作区一条：

```yaml
repos:
  - docs/team-notes  # 省略 repo 时给个默认（需 allowDefaultRepo: true）
  - team-notes
  - project-notes
  - ~/.dsh
patterns:
  - '**/*-notes'     # 任意工作区里的 *-notes 都放行
```

`**` 跨目录分隔符，`*` 与 `?` 不跨。相对模式比对的是**相对会话工作区**的仓库路径，所以够不到工作区之外；
绝对模式比对绝对路径。

pattern 刻意**不做**两件事：

- **不参与默认仓库选择**：`repo_push({})` 仍要有具体根（来自 `repos` / `defaultRepo`）。只配 patterns 时必须传 `repo`。
- **不会回落成"整个工作区"**：只配 `patterns` 不配 `repos` 时的含义是"只有命中的仓"，不是"工作区全放行"——
  根目录的仓库依然被拒。

模式要收紧：`**/*-notes` 也会匹配 `old-notes`。

## 用法

`repo` 默认必填（只有配置 `allowDefaultRepo: true` 才能省略）。

```
repo_push({ repo: ".", paths: ["skills/a.md", "README.md"], message: "docs: 更新" })  # 提交并推送
repo_push({ repo: "." })                                                           # 只推送已有提交
repo_push({ repo: "notes", paths: ["daily/2026-11-04.md"], message: "..." })        # 指定另一个仓库
repo_push({ repo: ".", paths: ["x.md"], message: "...", push: false })              # 只提交
repo_push({ repo: ".", remote: "github" })                                         # 当前分支推到另一个远端
repo_push({ repo: ".", remote: "github", mirror: true })                           # 镜像全部分支与标签
repo_push({ repo: ".", prune: true })                                               # MR 合并后校验：远端分支已删且已合入 main
```

`remote` 从配置的 `remotes` 里选一个（默认取配置的 `remote`）；`mirror` 切换成下文的全部分支/标签推送。

- `paths` 是**相对仓库根**的显式路径，逐条校验；绝对路径与 `..` 越界都会被拒。
- 提交信息走 stdin，中文与多行安全。
- 只提交列出的路径，不碰别人暂存的内容。
- 不做 force push、不改远端与配置。

返回：

```json
{
  "ok": true,
  "action": "committed-and-pushed",
  "repo": "/path/to/repo",
  "branch": "main",
  "commit": "<sha>",
  "pushed": true,
  "upToDate": false,
  "code": "ok",
  "detail": "abc1234..def5678  main -> main",
  "output": "..."
}
```

`action`：`committed-and-pushed` / `pushed` / `committed` / `nothing-to-do` / `sync-failed` /
`commit-failed-sync` / `push-failed` / `commit-failed-push` / `mirrored` / `prune-verified` / `failed`。

### 推送前先与远端对齐

沙箱里 `git pull` 同样跑不了（一样的管道限制），所以这一步由工具代劳：

| `sync` | 行为 |
| --- | --- |
| `ff-only`（默认） | `git fetch` 后，**只有本地没有远端缺少的提交时**才快进合并；分叉则返回 `non-fast-forward`，不改历史。 |
| `rebase` | `git fetch` 后把本地提交重放到远端之上（`--autostash`，工作区有未提交改动也能跑）。冲突会 abort，仓库恢复到 rebase 之前。 |
| `none` | 直接推；分叉时返回 `non-fast-forward`。 |

只会重写**尚未推送**的本地提交，且只发生在 `rebase` 模式。工具永不 force push。

fetch 超时或网络抖动**不会**卡死推送：同步被跳过并在结果里注明，推送照常尝试；
只有 rebase 冲突这类需要人处理的情况才会中止。

### 镜像模式

`mirror: true` 把**已有**的分支与标签推到某个远端——典型用法是把共享仓推到 GitHub 只读镜像：

```
repo_push({ repo: ".", remote: "github", mirror: true })
```

按顺序执行 `git push <remote> --all`、再 `git push <remote> --tags`（git 不允许 `--all` 与 `--tags`
同时出现），第一条失败即停。不提交、不 fetch、不 rebase，也不加 force：刻意不用 `--mirror`，
因为它会删掉只存在于镜像侧的引用。

镜像模式要求 `allowPush: true`，并会以 `invalid-args` 拒绝 `paths`、`message`、`branch` 与
`push: false`。`branch` 是拒绝而不是忽略：`--all` 本来就推全部分支，接受一个分支参数会暗示
git 做不到的收窄。成功时结果带 `action: "mirrored"`、被推的 `remote` 与 `pushed: true`。

`remote` 必须在 `remotes` 里，否则在跑任何命令之前就返回 `invalid-args`；远端本身仍需在仓库里存在。

### 合并后校验（prune）

MR 合并后、移除工作树之前，用 `prune: true` 做一次门禁：

```
repo_push({ repo: "<工作树路径>", prune: true })
repo_push({ repo: "<工作树路径>", prune: true, base: "release/1.0" })   # 集成分支不是 main 时
```

它只做校验，不提交、不推送、不改工作树，也不删本地分支：

1. `git fetch --prune --no-tags <remote> +refs/heads/*:refs/remotes/<remote>/*`，把远端已删除的分支从本地跟踪引用里清掉；
2. 确认 `<remote>/<branch>` 已不存在（服务端 MR 合并后删源分支）；
3. 确认当前分支已合入 `<remote>/<base>`（默认 `main`）：
   - merge commit / fast-forward：祖先关系；
   - rebase / cherry-pick：补丁等价；
   - squash：分支改过的路径在 base 上内容一致（较保守，base 合并后又改过同一文件会判失败，此时人工确认）。

成功返回 `action: "prune-verified"`、`merged: true`、`remoteBranchRemoved: true` 与 `mergeMethod`
（`ancestor` / `patch-equivalent` / `content`）。只有这时才继续 `task-worktree.py remove` 和
`git branch -D`。

与 mirror 一样，prune 拒绝互相矛盾的入参：`paths`、`message`、`branch`、`mirror`、`push: true`
都返回 `invalid-args`；它不消费 `allowPush`，`allowPush: false` 时也能校验。

### 传输操作（`repo_sync`）

`repo_sync` 把其余需要管道子进程的 git 操作搬到宿主进程：

```
repo_sync({ action: "clone", source: "<URL 或本地路径>", dest: "repoA", branch: "main" })
repo_sync({ action: "clone", source: "<ssh URL>", dest: "repoA", branch: "ReleaseX", sshKey: "C:/keys/id_rsa" })
repo_sync({ action: "clone", source: "<URL>", dest: "cache/repo.git", branch: "snk", partial: true, sshKey: "C:/keys/id_rsa" })
repo_sync({ action: "clone", source: "<URL>", dest: "cache/repo.git", branch: "ReleaseX", singleBranch: true, partial: true })
repo_sync({ action: "hydrate", repo: "cache/repo.git", branch: "<commit>", pathsFile: "paths.txt" })
repo_sync({ action: "fetch", repo: "repoA", remote: "origin", prune: true })
repo_sync({ action: "pull", repo: "repoA", branch: "main" })
repo_sync({ action: "ls-remote", source: "<URL 或路径>" })
repo_sync({ action: "remote-update", repo: "repoA" })
repo_sync({ action: "remote-prune", repo: "repoA" })
repo_sync({ action: "submodule-update", repo: "repoA" })
repo_sync({ action: "archive", source: "<URL>", branch: "main", dest: "out/a.tar" })
repo_sync({ action: "lfs-fetch" | "lfs-pull" | "lfs-push", repo: "repoA" })
```

- **clone 源地址不设白名单**，但仍拒绝会在本地执行命令的 `ext::` / `fd::` 协议；`dest` 必须在会话工作区内，已存在的非空目录（非 git 仓库）会被拒绝。
- **显式指定分支与 SSH 私钥**：`branch` 会作为 `clone --branch` 检出指定分支；`singleBranch: true` 另加 `--single-branch`，只拉取该分支/标签的历史（省略 `branch` 时只拉远端默认分支），避免全 refs clone 的额外对象；后续 `fetch` 默认只更新该分支，需要其它分支时显式传 `branch`。可选 `sshKey` 指定私钥文件路径（绝对路径或相对会话工作区，必须真实存在），通过 `-c core.sshCommand=ssh -i "<key>" -o IdentitiesOnly=yes -o BatchMode=yes` 传给所有传输动作（clone/fetch/pull/ls-remote/remote/submodule/archive/lfs）。该参数只接受密钥路径、不接受完整 ssh 命令；新 clone 的仓库不会把密钥路径写入本地配置。
- **幂等 clone 与 Windows ssh 兜底**：`dest` 已是 git 仓库时跳过 clone，返回 `action: "exists"` 与 HEAD 摘要；Windows 上统一用原生 OpenSSH：`gitEnv()` 把原生 OpenSSH 目录放到 `PATH` 最前并设置 `GIT_SSH`/`GIT_SSH_VARIANT=ssh`、清除会压过它的 `GIT_SSH_COMMAND`；`safeGitArgs()` 用 `core.sshCommand=ssh`（不写绝对路径，避免 Git for Windows 部分克隆在尾段异常断开）。遇到 ssh 管道 / `ssh variant 'simple'` 失败只切原生 OpenSSH 重试一次；退出码 0 的 `mkstemp` known_hosts 告警不算失败；`git` 不在 PATH 时按 Fork → GitHub Desktop → 常规安装位置探测客户端自带 git（只认不装）。
- **部分克隆与按需补齐（`partial` / `hydrate`）**：`clone` 传 `partial: true` 时执行 `--filter=blob:none --no-checkout`，只取 commit/tree 对象、不下载文件 blob、不检出工作树；clone 后会校验 `remote.origin.promisor=true` 与 `remote.origin.partialclonefilter=blob:none`，若远端服务器不支持（忽略 filter）会清理目标目录并返回 `filter-unsupported`。`hydrate` 读取 `pathsFile`（工作区内、每行一个仓库内相对路径，上限 8MB），按 `branch` 指定的 commit/ref 找到这些路径的 blob，只对本地缺失的 blob 通过宿主侧 git 按需拉取（不补齐资产等未列出的 blob）；仓库不是部分克隆返回 `hydrate-unsupported`，远端不支持按需拉取或仍缺对象返回 `filter-unsupported` 并说明所需服务端能力。
- 部分克隆中途失败（如远端在过滤 pack 传输后段断开连接 / early EOF，常见于声明支持 `filter` 但服务端 Git 版本较旧或实现异常）时会清理半成品目标目录并返回 `partial-clone-failed`，说明服务端需检查的版本/`uploadpack.allowFilter` 配置以及可去掉 `partial` 重新完整克隆。
- **远端服务器支持要求**：`partial` / `hydrate` 依赖远端支持 Git 部分克隆能力——服务端需开启 `uploadpack.allowFilter`（filter 能力），并支持按需拉取缺失的 promisor 对象；GitLab / GitHub 及常见自建 Git 服务需使用支持并开启该能力的版本。服务器不支持时工具返回开发者可理解的 `filter-unsupported` / `hydrate-unsupported` 信息（含建议：升级/开启服务端配置，或去掉 `partial` 重新完整 clone）。`archive` 需要服务端支持 `upload-archive`，`lfs-*` 需要服务端与本地都支持 Git LFS，`submodule-update` 需要能访问各子模块 URL。
- **提交/推送白名单不变**：clone 或 fetch 的非白名单仓库仍然不能通过 `repo_push` 提交或推送；clone 结果里可用 `trusted: false` 看出目标不在白名单内。
- **不可信仓库**：不在 `repos`/`patterns`/`trustedRepos` 内的仓库按不可信内容处理：hooks 被绕过（`core.hooksPath` 指向空的临时目录），扫描本地配置中的可执行项（`core.hooksPath`、`core.sshCommand`、`credential.*`、`filter.*`、`merge.*.driver`、`diff.*.textconv`、`protocol.*.allow`、`submodule.*.update = !...` 等），发现即拒绝；默认不递归子模块；禁用 `ext::`/`fd::`。`repos`/`patterns` 内仓库默认受信，其他的要显式加入 `trustedRepos` 才受信。
- **pull** 跟随配置的 `sync` 模式（默认 `ff-only`，`sync: rebase` 时 rebase）；冲突会 abort 并返回 `rebase-conflict`，永不 force 或生成 merge commit。`lfs-push` 还要求仓库在白名单内且 `allowPush: true`。
- **长耗时与超时**：有 job 注册表时，传输执行注册为后台 job 并持续输出进度（约每 2.5 秒写入一条进度，UI 进度行约每秒更新）。调用最多等待 `timeoutMs`；仍在运行则返回 `action: "running"` + `jobId` + 最新进度，而不是杀掉传输；之后用 `job_output` 查看、`job_kill` 终止。没有 job 注册表时退化为受 `timeoutMs` 限制的前台命令。

### 失败码

| code | 含义 / 下一步 |
| --- | --- |
| `auth` | SSH / HTTPS 凭据被拒。修凭据，别盲目重试。 |
| `network` | DNS、连接失败或代理问题。 |
| `non-fast-forward` | 远端有你没有的提交。设 `sync: rebase`，或先 `pull --rebase` 再推；本工具永不强推。 |
| `rebase-conflict` | `sync: rebase` 遇到冲突；已 abort，仓库保持原样，需人工处理。 |
| `not-a-repo` / `detached-head` | 不是 git 工作区，或 HEAD 处于游离状态。 |
| `path-not-matched` | `paths` 里有工作区中不存在的路径。 |
| `timeout` | 超过 `timeoutMs`；查网络或推送体积。 |
| `remote-branch-exists` | prune 时远端仍能查到该分支：MR 未合并，或服务端没删源分支；不要移除工作树。 |
| `base-not-found` | prune 时找不到 `<remote>/<base>`；确认 `base`（默认 `main`）或先 fetch。 |
| `branch-not-merged` | prune 时远端分支已删，但当前分支的提交/内容不在 base 上；不要移除工作树，先确认 MR。 |
| `untrusted-config` | 非白名单仓库的本地配置或 `.gitmodules` 含可执行项；加入 `repos`/`trustedRepos` 或移除该项。 |
| `filter-unsupported` | 远端服务器不支持部分克隆的 filter 能力或按需拉取缺失 blob（需 GitLab/GitHub 等开启 `uploadpack.allowFilter` 并支持 promisor 对象拉取）；升级/开启服务端配置，或去掉 `partial` 重新完整 clone。 |
| `partial-clone-failed` | 部分克隆已开始但过滤传输中断（如 sideband disconnect / early EOF；可能是服务端过滤 pack 兼容、网络中断或客户端 ssh 配置差异）；检查服务端 Git 版本/`uploadpack.allowFilter` 与客户端 git/ssh 配置，或去掉 `partial` 重新完整 clone。 |
| `hydrate-unsupported` | `hydrate` 目标仓库不是部分克隆（未配置 `remote.origin.promisor`），无法按需补齐 blob；请用 `partial: true` 重新 clone，或恢复完整对象库。 |
| `hydrate-failed` | 补齐缺失 blob 时失败（非认证/网络/服务器能力错误）；查看 `detail` / `output`。 |
| `aborted` | 等待传输 job 时调用被取消。 |
| `running` | 非失败：`repo_sync` 把长传输提升为后台 job，用返回的 `jobId` 和 `job_output` 查看进度。 |
| `invalid-args` / `invalid-config` | 调用或插件配置有误，**没有执行任何命令**；镜像模式下的提交/分支参数冲突、prune 模式下的提交/推送参数冲突也归这里。 |

## 安全模型

- 工具**刻意**在宿主进程执行 git——这才是绕开管道限制的关键。白名单是权限边界：白名单内的仓库，
  agent 可以推任意内容。
- `repo_push` 只执行 `add -- <paths>` / `commit -F - -- <paths>` / `push <remote> <branch>`；镜像模式额外只执行
  `push <remote> --all` / `--tags`；prune 模式只执行 `fetch --prune` 与 `show-ref` / `rev-parse` /
  `merge-base` / `cherry` / `diff` / `rev-list` 这类只读校验。`repo_sync` 只执行上列固定传输动作。无 force push、无 remote 改写、无任意 shell。
- `repo_sync` 放开的只是传输（clone/fetch/pull/...），**绝不授予提交/推送权限**；白名单外仓库按不可信内容处理（禁仓库 hooks/本地配置命令，含可执行项的本地配置直接拒绝），白名单内仓库默认受信。clone/archive 目标必须留在会话工作区内。
- `sshKey` 只作为 `ssh -i` 的密钥文件路径（校验存在且为普通文件，拒绝引号/控制字符），并强制 `IdentitiesOnly=yes`、`BatchMode=yes`；不能通过它注入任意 ssh 命令。
- `hydrate` 只读取会话工作区内的 `pathsFile`（拒绝越界/绝对路径/NUL，限制体积与仓库内相对路径），并且只通过仓库配置的 promisor 远端补齐 `pathsFile` 指向的缺失 blob；不执行任意 blob 拉取或 shell。
- 远端名是第二道白名单：`remote` 必须是 `remotes` 之一，且名字只能匹配 `^[A-Za-z0-9._-]+$`，
  （现为 `^(?!-)[A-Za-z0-9._-]+$`），
  所以无法通过 `remote` 参数夹带 git 选项。
- 用的是当前用户凭据（`~/.ssh` 或凭据助手）；agent 密钥应无口令，宿主里无法交互输入。

## 安全

本包在宿主进程里执行 `git`（这正是它的用途），会读写白名单仓库里的文件，并用你的凭据访问网络。
零运行时依赖、无安装脚本。**白名单就是安全边界。**

威胁模型与漏洞报告方式见 [SECURITY.md](SECURITY.md)。

## 平台支持

| 平台 | 沙箱机制 | 沙箱内 `git push` | 本插件 |
| --- | --- | --- | --- |
| Windows | 受限令牌（Low 完整性、write-restricted SID） | **被拒**——令牌无法为子进程创建管道 stdio（`cannot create standard input pipe` / `unable to fork`） | 必需 |
| Linux | bubblewrap / Landlock | 正常 | 可选 |
| macOS | Seatbelt（`sandbox-exec`） | 正常 | 可选 |

POSIX 后端只限制**文件写入**，不阻止进程以管道方式启动子进程，所以 git 的传输在那些沙箱里照常工作。
本插件在所有平台都能正常运行（只是把 git 放到宿主进程跑），常开无副作用——**只有 Windows 需要它**。

CI 在 Linux 与 Windows、Node 20 与 22 上跑测试。

## 开发

```bash
npm test        # node test/run.mjs —— 零依赖单进程（不 spawn 子进程）
```

测试器是普通脚本而非 `node --test`：后者会为每个文件 spawn 子进程，正好是受限沙箱拒绝的操作。

## 许可

MIT
