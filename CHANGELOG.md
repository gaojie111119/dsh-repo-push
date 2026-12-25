# Changelog

All notable changes to `dsh-repo-push` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.5] — 2026-12-25

### Added

- `repo_sync` clone `singleBranch: true`: adds `--single-branch` so only the history of `branch` (or the remote
  default branch when omitted) is fetched; combined with `branch` and `partial`, this avoids downloading objects
  from every remote branch/tag when only a pinned branch/tag is needed.

## [0.5.6] — 2026-12-25

### Fixed

- Do not put an absolute Windows path in `-c core.sshCommand`: Git for Windows partial clones
  (`--filter=blob:none`) could disconnect near the end of transfer when `core.sshCommand` contained a path.
  `gitEnv()` now puts the native OpenSSH directory first on `PATH` and sets `GIT_SSH` as fallback, while
  `safeGitArgs()` uses `core.sshCommand=ssh` (and `ssh -i ...` when `sshKey` is given).

## [0.5.4] — 2026-12-25

### Fixed

- Partial clone failures caused by remote sideband disconnects (for example an older GitLab/Git server that
  advertises `filter` but drops the filtered pack near completion) now return `code: "partial-clone-failed"`
  with an actionable detail naming the server-side requirement (`uploadpack.allowFilter` / server Git version)
  and the option to retry without `partial`; the half-created destination directory is cleaned up.

## [0.5.3] — 2026-12-25

### Added

- `repo_sync` clone `partial: true`: `--filter=blob:none --no-checkout` partial clone; verifies the remote applied
  the filter and returns developer-readable `filter-unsupported` (with server capability guidance) or cleans up
  when unsupported.
- New `repo_sync` action `hydrate` with `pathsFile`: fetches only the missing blobs for the listed repo-relative
  paths at a commit/ref via host-side git promisor on-demand fetch; returns `hydrate-unsupported` for non-partial
  repositories and `filter-unsupported` / `hydrate-failed` with actionable detail on server or fetch failures.
- Documented remote server requirements (GitLab/GitHub/self-hosted: `uploadpack.allowFilter` + promisor object
  fetch; `upload-archive`, Git LFS, submodule access).

## [0.5.2] — 2026-12-23

### Added

- `repo_sync` now accepts an optional `sshKey` private-key path for network actions and passes it to ssh via
  `-c core.sshCommand=<ssh> -i "<key>" -o IdentitiesOnly=yes -o BatchMode=yes`. The key file must exist and be a
  regular file; quotes/control characters are rejected and the key path is never persisted into cloned repositories.
  Combined with the existing explicit `branch` (`clone --branch`), this allows cloning/fetching repositories that
  use a dedicated SSH key.

## [0.5.1] — 2026-12-23

### Added

- `repo_sync` clone is now idempotent for existing repositories: an existing git repository at `dest` is skipped
  with `action: "exists"` plus its HEAD line; Windows host git forces native OpenSSH with
  `GIT_SSH`/`GIT_SSH_VARIANT=ssh` (clearing `GIT_SSH_COMMAND`) and retries at most once on ssh pipe /
  `ssh variant 'simple'` failures; `mkstemp` known_hosts warnings with exit code 0 stay successful; `git` not on
  PATH falls back to probing client-bundled git executables without installing anything.

## [0.5.0] — 2026-12-23

### Added

- New host tool `repo_sync` covering the transport operations that hit the Windows sandbox pipe restriction:
  `clone`, `fetch`, `pull`, `ls-remote`, `remote-update`, `remote-prune`, `submodule-update`, `archive`,
  `lfs-fetch`, `lfs-pull`, `lfs-push`. Tool schema and description are kept minimal (one tool, action enum,
  seven short parameters).
- Clone source addresses are unrestricted (except `ext::` / `fd::`); clone/archive destinations must stay inside
  the session workspace. Commit/push still requires the `repos` / `patterns` allowlist — cloned non-whitelisted
  repositories are reported as `trusted: false` and cannot be pushed.
- Untrusted repositories (outside `repos` / `patterns` / `trustedRepos`) bypass hooks, refuse executable local
  config / `.gitmodules` entries (`untrusted-config`), disable `ext::` / `fd::`, and avoid submodule recursion
  during clone.
- New config keys `fetchRoots` (extra non-whitelisted repository roots allowed for transport) and `trustedRepos`
  (extra repositories trusted to run their own hooks/local-config commands; whitelisted repos are trusted by
  default).
- Transport calls run as background jobs when the job registry is available: progress lines are appended about
  every 2.5s and a UI progress line updates about every 1s. A call waits up to `timeoutMs`, then returns
  `action: "running"` + `jobId` + the latest progress instead of killing the transfer; follow up with
  `job_output` / `job_kill`. Without a job registry it falls back to a bounded foreground command.
- New failure codes `untrusted-config`, `aborted`, and the non-failure `running` action.

## [0.4.0] — 2026-12-09

### Added

- `repo_push({ prune: true })`: verify-only mode for the window between an MR merge and removing the task
  worktree. It runs `git fetch --prune --no-tags <remote> +refs/heads/*:refs/remotes/<remote>/*`, confirms the
  current branch's remote-tracking ref is gone, then confirms the branch is in `<remote>/<base>` (default
  `main`). Merge detection tries ancestry (merge commit / fast-forward), patch equivalence (rebase /
  cherry-pick) and, for squash merges, content equality on the paths the branch changed. Successful results use
  `action: "prune-verified"` with `merged`, `remoteBranchRemoved` and `mergeMethod`.
- `base` argument for prune (default `main`); rejected outside prune mode.

### Changed

- Prune mode does not commit, push, change the worktree or delete local branches. `paths`, `message`,
  `branch`, `mirror` and `push: true` are rejected with `invalid-args` before any git command runs.
  `allowPush: false` does not block prune, because it never pushes.
- New failure codes `remote-branch-exists`, `base-not-found` and `branch-not-merged` make the gate's
  outcome explicit; fetch failures keep the usual `auth` / `network` / `timeout` classification.

## [0.3.0] — 2026-11-23

### Added

- `remotes` config (`string[]`, default `['origin']`): the allowlist of remote names a call may
  target. Names must match `^[A-Za-z0-9._-]+$`; blank entries are dropped, duplicates removed, and
  invalid names are reported by config validation.
- `repo_push` accepts `remote` (defaults to `config.remote`) and `mirror` (default `false`).
  `remote` must be listed in `remotes`; otherwise the call fails with `invalid-args`.
- Mirror mode: `git push <remote> --all`, then `git push <remote> --tags`, stopping at the first
  failure. It does not commit, fetch or rebase, and returns `action: "mirrored"` with `remote` and
  `pushed: true`.
- Tests for the default remote, remote allowlisting, mirror command order and failure stop, mirror
  argument conflicts, and the tool-level `invalid-args` wiring.

### Changed

- `synchronize` and `pushBranch` use the selected remote instead of the global `config.remote`;
  with the default configuration the executed commands are unchanged.

### Breaking changes and migration

- `remote` must be listed in `remotes`. A deployment that set `remote` to a non-`origin` name and
  has no `remotes` now reports `invalid-config`; add the name, e.g. `remotes: [github]`.
- In mirror mode `paths`, `message`, `branch` and `push: false` are rejected with `invalid-args`.
  `branch` is rejected rather than ignored because `--all` always pushes every branch: accepting a
  branch would imply a narrowing git cannot perform, and silently ignoring it would hide the
  mismatch. `--mirror` is deliberately not used because it deletes refs that exist only on the
  mirror.

## [0.2.1] — 2026-11-04

### Added

- TypeScript declarations (`lib/index.d.ts`, `types` field) for the plugin config,
  the `repo_push` arguments and its result.
- GitHub Actions workflow running the test suite on Node 20/22, Linux and Windows.
- `SECURITY.md` describing the package's capabilities and the threat model.
- README "Security" section pointing at the above.
- README "Platform support" table: the plugin is *required* only on Windows; Linux/macOS
  sandboxes (bubblewrap/Landlock/Seatbelt) do not block git's child pipes.
- Tests are platform-neutral: absolute paths are built with `path.resolve` instead of
  relying on Windows drive-letter literals, so the suite also passes on Linux CI.

## [0.2.0] — 2026-11-04

### Added

- `patterns` (glob allowlist), `~` expansion and workspace-relative `repos` entries.
- `sync` (`none` / `ff-only` / `rebase`): fetch and align with the remote before pushing.
- `allowDefaultRepo` (default off): `repo` is required unless explicitly enabled.
- Committing deletions: paths already removed from the work tree are accepted when
  the index records the deletion.

### Changed

- Renamed from `dsh-docs-push`; the tool is `repo_push`.
- A failing `fetch` no longer blocks the push; it is reported in `detail` and the
  push still runs. A rebase conflict aborts and leaves the repository untouched.

## [0.1.0]

- Initial implementation: whitelisted repository roots, explicit-path commits and a
  host-process push that works under the Windows `workspace-write` sandbox.
