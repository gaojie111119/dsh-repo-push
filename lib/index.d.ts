// Type declarations for dsh-repo-push.
//
// The runtime module is plain ESM JavaScript (see lib/index.js); this file only
// describes the plugin shape and the tool payloads so TypeScript consumers and
// editors get help without a build step.

/** Plugin configuration (the `config:` block of the `repo-push` row). */
export interface RepoPushConfig {
  /** Allowlisted repository roots. Absolute paths are used as-is; relative ones resolve against the session workspace and only count when the directory exists. `~` expands to the home directory. Empty means "the session workspace only". */
  repos?: string[]
  /** Glob patterns that also authorize a repository root. Relative patterns match the workspace-relative path, absolute ones the absolute path. Authorization only — never picks the default repository. */
  patterns?: string[]
  /** Repository used when a call omits `repo`; only honored with `allowDefaultRepo: true`. */
  defaultRepo?: string
  /** Remote names a call may target. Each must match `^[A-Za-z0-9._-]+$`; blank entries are dropped and duplicates removed. Default `['origin']`. */
  remotes?: string[]
  /** Default remote for calls. Must appear in `remotes` and already exist in the repository. Default `origin`. */
  remote?: string
  /** Pre-push alignment with the remote: fetch, then integrate. Default `ff-only`. */
  sync?: 'none' | 'ff-only' | 'rebase'
  /** Set to `false` for a commit-only deployment. Default `true`. */
  allowPush?: boolean
  /** When `false` (default) every call must name its `repo`. */
  allowDefaultRepo?: boolean
  /** Extra local repository roots where transport actions (fetch/pull/...) are allowed outside the whitelist and session workspace. */
  fetchRoots?: string[]
  /** Repository roots explicitly trusted to execute their own hooks/local-config commands even when not in `repos`/`patterns`. Whitelisted repositories are trusted by default. */
  trustedRepos?: string[]
  /** Per-git-command timeout in milliseconds. Default `120000`. */
  timeoutMs?: number
  /** git executable path or command name. Default `git`. */
  gitPath?: string
}

/** Arguments accepted by the `repo_push` tool. */
export interface RepoPushArgs {
  /** Repository path: absolute, or relative to the session workspace. Required unless `allowDefaultRepo` is on. */
  repo?: string
  /** Commit message. Required when `paths` is given. */
  message?: string
  /** Explicit paths to commit, relative to the repository root. Omit to only push existing commits. */
  paths?: string[]
  /** Push to the remote. Default `true`. */
  push?: boolean
  /** Branch to push. Defaults to the current branch; rejected in mirror mode. */
  branch?: string
  /** Remote to push to. Defaults to the configured `remote`; must appear in `remotes`. */
  remote?: string
  /** Push every branch and tag (`--all`, then `--tags`) instead of committing and pushing one branch. Default `false`. */
  mirror?: boolean
  /**
   * Verify-only mode: `git fetch --prune`, then confirm the current branch is gone from the remote and is
   * merged into `base` (default `main`). Does not commit, push, or touch the worktree. Use after an MR merge
   * and before removing the task worktree. Default `false`.
   */
  prune?: boolean
  /** Integration branch compared in prune mode. Default `main`; rejected outside prune mode. */
  base?: string
}

/** Terminal state of one `repo_push` call. */
export type RepoPushAction =
  | 'committed-and-pushed'
  | 'pushed'
  | 'committed'
  | 'nothing-to-do'
  | 'sync-failed'
  | 'commit-failed-sync'
  | 'push-failed'
  | 'commit-failed-push'
  | 'mirrored'
  | 'prune-verified'
  | 'failed'

/** Stable failure codes returned in `code`. */
export type RepoPushFailureCode =
  | 'ok'
  | 'auth'
  | 'network'
  | 'non-fast-forward'
  | 'rebase-conflict'
  | 'not-a-repo'
  | 'detached-head'
  | 'path-not-matched'
  | 'timeout'
  | 'spawn-failed'
  | 'git-failed'
  | 'remote-branch-exists'
  | 'base-not-found'
  | 'branch-not-merged'
  | 'invalid-args'
  | 'invalid-config'

/** Result payload of one `repo_push` call. */
export interface RepoPushResult {
  ok: boolean
  action: RepoPushAction
  repo: string
  branch: string
  /** Remote that was pushed to; set for mirror and prune results. */
  remote?: string
  /** Integration branch checked in prune mode (default `main`). */
  base?: string
  /** HEAD after the call; empty when nothing was committed. */
  commit: string
  pushed: boolean
  upToDate: boolean
  /** Prune result: the branch is merged into `base`. */
  merged?: boolean
  /** Prune result: the remote branch no longer exists after `fetch --prune`. */
  remoteBranchRemoved?: boolean
  /** Prune result: how the merge was proven. */
  mergeMethod?: 'ancestor' | 'patch-equivalent' | 'content'
  code: RepoPushFailureCode | (string & {})
  detail: string
  /** Tail of the git output, for diagnosis. */
  output: string
}

/** Arguments accepted by the `repo_sync` transport tool. */
export interface RepoSyncArgs {
  /** Transport action: clone, fetch, pull, hydrate, ls-remote, remote-update, remote-prune, submodule-update, archive, lfs-fetch, lfs-pull or lfs-push. */
  action?: string
  /** Local repository path (absolute or relative to the session workspace). */
  repo?: string
  /** Source URL or local path for clone, ls-remote and archive. */
  source?: string
  /** Clone destination or archive output path; must remain inside the session workspace. */
  dest?: string
  /** Remote name; must appear in `remotes`. */
  remote?: string
  /** Branch or ref name (commit/ref for hydrate). */
  branch?: string
  /** Prune deleted remote refs for fetch / remote actions. */
  prune?: boolean
  /** Path to an SSH private key file for network actions (optional). */
  sshKey?: string
  /** Clone as a partial clone (`--filter=blob:none --no-checkout`); requires remote server support. */
  partial?: boolean
  /** Hydrate path list file (inside the session workspace, one repo-relative path per line). */
  pathsFile?: string
}

/** Result payload of one `repo_sync` call. */
export interface RepoSyncResult {
  ok: boolean
  action: string
  code: string
  detail: string
  output: string
  repo?: string
  branch?: string
  remote?: string
  /** Present when a long transport call was promoted to a background job. */
  jobId?: string
  /** Whether the target repository is in the commit/push whitelist (or trustedRepos). */
  trusted?: boolean
}

/** The minimal slice of the Cordis context this plugin uses. */
export interface PluginContextLike {
  tools: {
    register(definition: {
      name: string
      description: string
      parameters: Record<string, unknown>
      output: { schema: Record<string, unknown>; render: (args: RepoPushArgs, value: RepoPushResult) => unknown }
      execute: (args: RepoPushArgs, exec?: unknown) => Promise<RepoPushResult>
      isConcurrencySafe: () => boolean
    }): void
  }
}

export declare const name: 'dsh-repo-push'
export declare const inject: readonly ['tools']
export declare function apply(ctx: PluginContextLike, config?: RepoPushConfig): void
export declare function createSyncTool(
  config: RepoPushConfig,
  errors: string[],
  jobs: unknown,
  transport?: (...args: unknown[]) => Promise<RepoSyncResult>,
): {
  name: 'repo_sync'
  description: string
  parameters: Record<string, unknown>
  output: { schema: Record<string, unknown>; render: (args: RepoSyncArgs, value: RepoSyncResult) => unknown }
  execute: (args: RepoSyncArgs, exec?: unknown) => Promise<RepoSyncResult>
  isConcurrencySafe: () => boolean
}
