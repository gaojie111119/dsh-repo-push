# dsh-repo-push

A [DSH](https://github.com/deepseek-ai/deepseek-harness) host plugin that lets an agent **commit and push a git repository** from the host process while the session stays
in `workspace-write` mode. It registers `repo_push` and `repo_sync`. Typical use: docs and knowledge-base
repositories that an agent maintains on its own; `repo_sync` covers the other host-side git
transfers (`clone`, `fetch`, `pull`, `ls-remote`, `remote`, `submodule`, `archive`, `lfs`).

[中文说明](README.zh.md)

## Why this exists

On Windows the DSH sandbox runs commands under a restricted token (low integrity, write-restricted SIDs). A
restricted process **cannot spawn a child with piped stdio** — the named-pipe client end is not granted to the
restricting SIDs. Git's entire remote transport (`ssh.exe`, `git-remote-https`, `git-receive-pack`) is built on
piped child processes, so every network operation fails:

```
error: cannot create standard input pipe for ...\System32\OpenSSH\ssh.exe: Permission denied
fatal: unable to fork
```

It is not an SSH problem — switching to `https://` reports `cannot create standard input pipe for remote-https`.
Local `git add` / `git commit` are unaffected; only fetching from or pushing to a remote breaks.

This plugin moves `add → commit → push` into the DSH **host process** (the same process that already spawns MCP
servers and native workers), so the session keeps its sandbox and pushes need no approval.

## Install

```bash
dsh plugin --profile <profile> add dsh-repo-push
```

Development against a local checkout:

```bash
dsh plugin --profile <profile> add "$DSH_HOME/tools/dsh-repo-push"
# linked ESM modules are not hot-reloaded: toggle the row (or restart DSH) after editing lib/*
```

The plugin is a bundle patch that inserts one row (`id: repo-push`).

## Configure

```yaml
- id: repo-push
  name: dsh-repo-push
  config:
    repos:
      - /home/me/notes          # or C:/Users/me/docs
      - /home/me/handbook
    defaultRepo: /home/me/notes
    remotes: [origin, github]   # github is the read-only mirror
    remote: origin
    allowPush: true
    fetchRoots: []              # extra non-whitelisted repos allowed for fetch/pull
    trustedRepos: []            # extra repos trusted to run their own hooks/config
    timeoutMs: 120000
    gitPath: git
```

| Key | Type | Default | Meaning |
| --- | --- | --- | --- |
| `repos` | `string[]` | `[]` | Allowlist of repository roots. Absolute paths are used as-is; **relative paths resolve against the session workspace**, and a relative entry only counts when that subdirectory exists. `~` expands to the home directory. Empty means only the current session workspace. Anything not listed is refused. |
| `patterns` | `string[]` | `[]` | Glob patterns that also authorize a repository root (see below). Relative patterns match the path relative to the session workspace; absolute patterns match the absolute path. **Authorization only** — a pattern never picks the default repo. |
| `defaultRepo` | `string` | `""` | Repository used when a call omits `repo` — only meaningful with `allowDefaultRepo: true`. |
| `remotes` | `string[]` | `['origin']` | Remote names a call may target. Each name must match `^(?!-)[A-Za-z0-9._-]+$`; blank entries are dropped and duplicates removed. `remote` must be one of them. |
| `remote` | `string` | `origin` | Default remote for calls; must appear in `remotes`. It must already exist in the repository. |
| `sync` | `'none' \| 'ff-only' \| 'rebase'` | `'ff-only'` | What to do before pushing: fetch, then integrate remote commits (see below). |
| `allowPush` | `boolean` | `true` | Set to `false` for a commit-only deployment. |
| `allowDefaultRepo` | `boolean` | `false` | When `false`, every call must name its `repo`. Set to `true` to let calls fall back to `defaultRepo` / the workspace root. |
| `fetchRoots` | `string[]` | `[]` | Extra local repository roots where `repo_sync` transport actions may run when the repo is not whitelisted. The session workspace is always transport-allowed. |
| `trustedRepos` | `string[]` | `[]` | Extra roots whose repositories are trusted to execute their own hooks/local-config commands. Repositories in `repos`/`patterns` are trusted by default; freshly cloned non-whitelisted repositories are not. |
| `timeoutMs` | `number` | `120000` | Per-git-command timeout; for `repo_sync` it is the foreground wait before promoting to a background job. |
| `gitPath` | `string` | `git` | Path or command name for the git executable. |

Invalid configuration never breaks host startup: the plugin still loads, and every call returns
`invalid-config` with the specific complaints.

`remote` must be listed in `remotes`. If you previously set `remote` to anything but `origin`, add
that name to `remotes` too (for example `remotes: [github]`); otherwise every call reports
`invalid-config`.

### The allowlist is the security boundary

`repos` is what stops the tool from touching a repository you did not intend — **anything not listed is
refused**. A call's `repo` (or the resolved default) is checked with symlinks and must land inside one of the
configured roots; anything else fails with `invalid-args`. Remote names are allowlisted the same way:
`remote` must be one of `remotes`. Keep both lists narrow.

### One config, several workspaces

Relative entries resolve against the session workspace on every call, and **a relative entry only counts when that
subdirectory exists in the current workspace**. That handles layouts where each workspace keeps its docs repo in a
different place:

```yaml
repos:
  - docs/team-notes   # workspaces that keep it under docs/
  - team-notes        # workspace that keeps it at the top level
```

When `allowDefaultRepo: true`, a call may omit `repo` and the tool resolves in this order: `defaultRepo` → the
**only** usable root → the root containing the session workspace. With the default `allowDefaultRepo: false`, a call
without `repo` is refused — the tool never picks a repository on its own. Even when enabled, several remaining roots
that cannot be tied to the workspace make the call fail rather than guess.

> Two checkouts of the same repository (e.g. the same docs repo checked out in two workspaces) are both pushable if
> both are listed. Push from one checkout and `pull` in the other; concurrent edits will diverge.

### Matching by directory name

When several workspaces keep their docs repo in differently named directories, a pattern saves one entry per
workspace:

```yaml
repos:
  - docs/team-notes  # gives omitted-`repo` calls a default (needs allowDefaultRepo: true)
  - team-notes
  - project-notes
  - ~/.dsh
patterns:
  - '**/*-notes'     # authorizes any workspace's *-notes repo
```

`**` crosses directory separators, `*` and `?` do not. A relative pattern is matched against the repository path
**relative to the session workspace**, so it cannot reach outside it; an absolute pattern matches the absolute path.

Two things patterns deliberately do not do:

- **They never choose the default repository.** `repo_push({})` still needs a concrete root, from `repos` /
  `defaultRepo`. With `patterns` alone, always pass `repo`.
- **They do not fall back to the workspace.** Configuring `patterns` without `repos` means "only matching
  repositories", not "the whole workspace" — so a workspace root repository stays refused.

Keep patterns tight: `**/*-notes` also matches `old-notes`.

## Use

`repo` is required unless `allowDefaultRepo: true` is configured.

```
repo_push({ repo: ".", paths: ["skills/a.md", "README.md"], message: "docs: update" })  # commit + push
repo_push({ repo: "." })                                                              # push existing commits only
repo_push({ repo: "notes", paths: ["daily/2026-11-04.md"], message: "..." })           # another repo
repo_push({ repo: ".", paths: ["x.md"], message: "...", push: false })                 # commit only
repo_push({ repo: ".", remote: "github" })                                            # push the current branch to another remote
repo_push({ repo: ".", remote: "github", mirror: true })                              # mirror every branch and tag
repo_push({ repo: ".", prune: true })                                                 # after MR merge: branch removed and merged into main
```

`remote` picks one of the configured `remotes` (default: the configured `remote`); `mirror` switches to the
all-branches/all-tags push described below.

`paths` are **relative to the repository root** and are validated one by one; absolute paths and `..` escapes are
rejected. Commit messages travel on stdin, so multi-line and non-ASCII messages are safe. Only those paths are
committed — the tool never touches work another person staged.

Returns:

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

`action` is one of `committed-and-pushed`, `pushed`, `committed`, `nothing-to-do`, `sync-failed`,
`commit-failed-sync`, `push-failed`, `commit-failed-push`, `mirrored`, `prune-verified`, `failed`.

### Staying in sync before pushing

The sandbox cannot run `git pull` either — same pipe restriction — so the tool does the fetch itself:

| `sync` | Behaviour |
| --- | --- |
| `ff-only` (default) | `git fetch`, then fast-forward merge **only if** the local branch has no commits the remote lacks. Diverged → `non-fast-forward`, nothing rewritten. |
| `rebase` | `git fetch`, then replay local commits on top of the remote (`--autostash`, so a dirty worktree works too). A conflict aborts the rebase and leaves the repository exactly as it was. |
| `none` | Push straight away; a diverged branch fails with `non-fast-forward`. |

Only commits that have not been pushed yet are ever rewritten, and only in `rebase` mode. The tool never force-pushes.

A fetch timeout or network hiccup never blocks the push: the sync is skipped, the result says so, and the push is
still attempted. Only conditions that need a human (a rebase conflict) abort.

### Mirror mode

`mirror: true` publishes **existing** branches and tags to a remote — typically a read-only GitHub
mirror of a shared repository:

```
repo_push({ repo: ".", remote: "github", mirror: true })
```

It runs, in order, `git push <remote> --all` and then `git push <remote> --tags` (git refuses
`--all` together with `--tags`), and stops at the first failure. Nothing is committed, fetched or
rebased, and no force flag is used: `--mirror` is deliberately not used because it deletes refs that
exist only on the mirror.

Mirror mode requires `allowPush: true` and rejects `paths`, `message`, `branch` and `push: false` with
`invalid-args`. `branch` is rejected rather than ignored because `--all` always pushes every branch;
honoring a branch argument would imply a narrowing git cannot perform. On success the result has
`action: "mirrored"`, the pushed `remote` and `pushed: true`.

`remote` must be listed in `remotes`; a name outside that list returns `invalid-args` before anything
runs. The remote itself still has to exist in the repository.

### Verifying a merged branch before cleanup (prune)

After an MR is merged, and before removing its worktree, make `prune: true` a gate:

```
repo_push({ repo: "<worktree>", prune: true })
repo_push({ repo: "<worktree>", prune: true, base: "release/1.0" })   # when the integration branch is not main
```

It only verifies: it does not commit, push, modify the worktree, or delete the local branch.

1. `git fetch --prune --no-tags <remote> +refs/heads/*:refs/remotes/<remote>/*` — drop remote-tracking refs whose
   branch was deleted on the server;
2. confirm `<remote>/<branch>` is gone (the MR deleted its source branch);
3. confirm the current branch is in `<remote>/<base>` (default `main`):
   - merge commit / fast-forward: ancestry;
   - rebase / cherry-pick: patch equivalence;
   - squash: the files changed by the branch have identical content on base (conservative — if base changed one of
     those files again after the merge, it fails; confirm by hand).

On success the result has `action: "prune-verified"`, `merged: true`, `remoteBranchRemoved: true` and
`mergeMethod` (`ancestor` / `patch-equivalent` / `content`). Only then continue with
`task-worktree.py remove` and `git branch -D`.

Like mirror mode, prune rejects contradictory arguments: `paths`, `message`, `branch`, `mirror` and
`push: true` return `invalid-args`. It does not consume `allowPush`, so it still works with
`allowPush: false`.

### Transport operations (`repo_sync`)

`repo_sync` runs the other git operations that need child-process pipes in the host process:

```
repo_sync({ action: "clone", source: "<url or local path>", dest: "repoA", branch: "main" })
repo_sync({ action: "clone", source: "<ssh url>", dest: "repoA", branch: "ReleaseX", sshKey: "C:/keys/id_rsa" })
repo_sync({ action: "clone", source: "<url>", dest: "cache/repo.git", branch: "snk", partial: true, sshKey: "C:/keys/id_rsa" })
repo_sync({ action: "clone", source: "<url>", dest: "cache/repo.git", branch: "ReleaseX", singleBranch: true, partial: true })
repo_sync({ action: "hydrate", repo: "cache/repo.git", branch: "<commit>", pathsFile: "paths.txt" })
repo_sync({ action: "fetch", repo: "repoA", remote: "origin", prune: true })
repo_sync({ action: "pull", repo: "repoA", branch: "main" })
repo_sync({ action: "ls-remote", source: "<url or path>" })
repo_sync({ action: "remote-update", repo: "repoA" })
repo_sync({ action: "remote-prune", repo: "repoA" })
repo_sync({ action: "submodule-update", repo: "repoA" })
repo_sync({ action: "archive", source: "<url>", branch: "main", dest: "out/a.tar" })
repo_sync({ action: "lfs-fetch" | "lfs-pull" | "lfs-push", repo: "repoA" })
```

- **Clone source is not allowlisted**; `ext::` / `fd::` protocols are still rejected because they execute local
  commands. `dest` must stay inside the session workspace; a non-empty directory that is not a git repository is
  rejected.
- **Explicit branch and SSH key**: `branch` is passed as `clone --branch`; `singleBranch: true` adds
  `--single-branch` so only that branch/tag history is fetched (or only the remote default branch when `branch` is
  omitted), avoiding extra objects from an all-refs clone; later fetches update that branch unless another `branch`
  is passed. Optional `sshKey` names a private key
  file (absolute or relative to the session workspace, must exist) and is applied through
  `-c core.sshCommand=ssh -i "<key>" -o IdentitiesOnly=yes -o BatchMode=yes` to every transport action
  (clone/fetch/pull/ls-remote/remote/submodule/archive/lfs). It accepts only a key path, never a full ssh command;
  the key path is not written into the cloned repository's local config.
- **Idempotent clone and Windows ssh fallback**: if `dest` is already a git repository, clone is skipped and returns
  `action: "exists"` with the HEAD summary. On Windows, host git uses native OpenSSH (`gitEnv()` prepends the native
  OpenSSH directory to `PATH`, sets `GIT_SSH` / `GIT_SSH_VARIANT=ssh`, and clears `GIT_SSH_COMMAND` which would
  override it; `safeGitArgs()` uses `core.sshCommand=ssh` without an absolute path to avoid a Git for Windows
  partial-clone disconnect); an ssh pipe / `ssh variant 'simple'`
  failure retries once with native OpenSSH; a `mkstemp` known_hosts warning with exit code 0 is not a failure; when
  `git` is not on PATH, client-bundled git executables are probed (Fork → GitHub Desktop → standard locations,
  never installed).
- **Partial clone and on-demand hydration (`partial` / `hydrate`)**: cloning with `partial: true` runs
  `--filter=blob:none --no-checkout` (commit/tree objects only, no blobs, no worktree). After cloning the tool
  verifies `remote.origin.promisor=true` and `remote.origin.partialclonefilter=blob:none`; if the remote ignored
  the filter the destination is cleaned up and `filter-unsupported` is returned. `hydrate` reads `pathsFile`
  (inside the session workspace, one repo-relative path per line, max 8MB), resolves those paths at the
  `branch` commit/ref, and fetches only the locally missing blobs via host-side git on-demand fetch (unlisted
  blobs such as large assets stay absent). Non-partial repositories return `hydrate-unsupported`; remotes that
  cannot serve on-demand promisor objects or still leave blobs missing return `filter-unsupported` with
  actionable guidance.
- If a partial clone fails mid-transfer (e.g. remote sideband disconnect / early EOF from an older server that
  advertises `filter` but drops the filtered pack), the half-created destination is cleaned up and
  `partial-clone-failed` is returned with server-side guidance and the option to retry without `partial`.
- **Remote server requirements**: `partial` / `hydrate` depend on Git partial-clone support on the server:
  `uploadpack.allowFilter` (filter capability) plus on-demand fetch of missing promisor objects. GitLab,
  GitHub and self-hosted Git servers need a supporting version with the feature enabled. When unsupported, the
  tool returns developer-readable `filter-unsupported` / `hydrate-unsupported` details (upgrade/enable the
  server, or re-clone fully without `partial`). `archive` requires `upload-archive`; `lfs-*` requires Git LFS on
  both ends; `submodule-update` requires access to each submodule URL.
- **Commit/push allowlist is unchanged**: a cloned or fetched non-whitelisted repository can never commit or push
  through `repo_push`. Clone responses include `trusted: false` when the destination is outside `repos`/`patterns`.
- **Untrusted repositories**: repositories outside `repos`/`patterns`/`trustedRepos` are treated as untrusted
  content. Their hooks are bypassed (`core.hooksPath` points to an empty temp dir), their local config is scanned
  for executable keys (`core.hooksPath`, `core.sshCommand`, `credential.*`, `filter.*`, `merge.*.driver`,
  `diff.*.textconv`, `protocol.*.allow`, `submodule.*.update = !...`, etc.) and refused if present, submodule
  recursion is off by default, and `ext::`/`fd::` are disabled. Repositories in `repos`/`patterns` are trusted
  by default; add others to `trustedRepos` only when you trust them.
- **Pull** follows the configured `sync` mode (`ff-only` unless `sync: rebase`); rebase conflicts abort and return
  `rebase-conflict`, never force or merge-commit. `lfs-push` additionally requires the repo to be whitelisted and
  `allowPush: true`.
- **Long operations and timeout**: when the job registry is available, each transport call runs as a background
  job with live progress lines (updated every ~2.5s and a UI progress line every ~1s). The call waits up to
  `timeoutMs`; if still running it returns `action: "running"` + `jobId` + the latest progress instead of killing
  the transfer. Continue with `job_output` and stop with `job_kill`. Without a job registry it falls back to a
  foreground command bounded by `timeoutMs`.

### Failure codes

| Code | Meaning / next step |
| --- | --- |
| `auth` | SSH or HTTPS credentials rejected. Fix the credential, do not retry blindly. |
| `network` | DNS / connection failure or proxy problem. |
| `non-fast-forward` | Remote has commits you do not have. Use `sync: rebase`, or `pull --rebase`, then retry. Force-push is never used. |
| `rebase-conflict` | `sync: rebase` hit a conflict; the rebase was aborted and the repository is unchanged. Resolve by hand. |
| `not-a-repo` / `detached-head` | Path is not a git work tree, or HEAD is detached. |
| `path-not-matched` | A `paths` entry does not exist in the work tree. |
| `timeout` | `timeoutMs` elapsed; check network or push size. |
| `remote-branch-exists` | prune found the branch on the remote: the MR is not merged, or the server kept the source branch. Do not remove the worktree. |
| `base-not-found` | prune cannot find `<remote>/<base>`; check `base` (default `main`) or fetch first. |
| `branch-not-merged` | prune found the remote branch gone, but the current branch's commits/content are not on base. Do not remove the worktree; check the MR. |
| `untrusted-config` | A non-whitelisted repository's local config or `.gitmodules` contains an executable entry; add it to `repos`/`trustedRepos` or remove the entry. |
| `filter-unsupported` | Remote server lacks partial-clone filter or on-demand missing-blob fetch support (enable `uploadpack.allowFilter` and promisor fetch on GitLab/GitHub/self-hosted servers); upgrade/enable it, or re-clone fully without `partial`. |
| `partial-clone-failed` | Partial clone started but the filtered transfer failed (e.g. sideband disconnect / early EOF on an older GitLab/GitHub/self-hosted server); check server Git version and `uploadpack.allowFilter`, or re-clone without `partial`. |
| `hydrate-unsupported` | `hydrate` target is not a partial clone (`remote.origin.promisor` not set); re-clone with `partial: true` or restore a complete object store. |
| `hydrate-failed` | Fetching missing blobs failed for a non-auth/network/server-capability reason; inspect `detail` / `output`. |
| `aborted` | The tool call was cancelled while waiting on a transport job. |
| `running` | Not a failure: `repo_sync` promoted a long transfer to a job; read progress with `job_output` using `jobId`. |
| `invalid-args` / `invalid-config` | Call or plugin configuration is wrong; nothing was executed. Mirror mode also rejects commit/branch arguments here, as does prune mode for commit/push arguments. |

## Security model

- The tool runs git in the host process **by design** — that is what escapes the pipe restriction. Treat the
  allowlist as a privilege boundary: an agent can push any content to an allowlisted repository.
- Only `git add -- <paths>`, `git commit -F - -- <paths>`, `git push <remote> <branch>` and — in mirror mode —
  `git push <remote> --all` / `--tags` are executed by `repo_push`. Prune mode only runs `fetch --prune` plus
  read-only checks (`show-ref`, `rev-parse`, `merge-base`, `cherry`, `diff`, `rev-list`). `repo_sync` only runs the
  fixed transport actions above. No force push, no remote rewriting, no arbitrary shell.
- `repo_sync` allows transport (clone/fetch/pull/...) without the commit/push allowlist, but **never** grants
  commit/push. Repositories outside the whitelist are untrusted: repo hooks/local-config commands are blocked and
  executable config keys are refused. Whitelisted repos are trusted by default. Destinations of `clone`/`archive`
  must stay inside the session workspace.
- `sshKey` is only used as the `ssh -i` key file path (must exist and be a regular file; quotes/control characters
  are rejected) with `IdentitiesOnly=yes` and `BatchMode=yes`; it cannot inject arbitrary ssh commands.
- `hydrate` only reads `pathsFile` inside the session workspace (rejects escapes/absolute paths/NUL, bounds size
  and repo-relative paths) and only fetches the missing blobs referenced by that list through the repository's
  configured promisor remote; no arbitrary blob fetch or shell.
- Remote names are a second allowlist: `remote` must be one of `remotes`, and every name must match
  `^(?!-)[A-Za-z0-9._-]+$`, so a call cannot smuggle extra git options through the remote argument.
- Credentials are the current user's (`~/.ssh` or a credential helper); the agent key should be passphrase-less,
  since the host cannot prompt interactively.

## Security

The package spawns `git` in the host process (that is the whole point), reads and writes
files in the allowlisted repositories, and reaches the network with your credentials. It has
zero runtime dependencies and no install scripts. The allowlist is the security boundary.

Details, threat model and how to report a vulnerability: [SECURITY.md](SECURITY.md).

## Platform support

| Platform | Sandbox | `git push` inside the sandbox | This plugin |
| --- | --- | --- | --- |
| Windows | restricted token (low integrity, write-restricted SIDs) | **blocked** — the token cannot create piped stdio for child processes (`cannot create standard input pipe` / `unable to fork`) | required |
| Linux | bubblewrap / Landlock | works | optional |
| macOS | Seatbelt (`sandbox-exec`) | works | optional |

The POSIX backends restrict **filesystem writes**; they do not stop a process from spawning a child with
pipes, so git's transports work normally there. The plugin still runs fine everywhere (it just executes git in
the host), so leaving it enabled is harmless — it is only *required* on Windows.

CI runs the test suite on Linux and Windows, Node 20 and 22.

## Development

```bash
npm test        # node test/run.mjs — zero-dependency, single process (no child spawn)
```

The test harness is a plain script on purpose: `node --test` spawns a child per file, which is exactly what a
restricted sandbox refuses.

## License

MIT
