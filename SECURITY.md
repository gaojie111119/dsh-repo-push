# Security policy

## What this package does

`dsh-repo-push` is a DSH host plugin that runs `git` **in the DSH host process** so that an
agent can commit and push while the session stays inside the Windows `workspace-write`
sandbox. The sandbox blocks piped child processes, so `git push` cannot work there; this
plugin is the escape hatch, deliberately.

Consequences you should know before installing it:

- It spawns `git` (`fetch`, `add`, `commit`, `merge`, `rebase`, `push`, plus read-only ref checks such as
  `show-ref`, `rev-parse`, `merge-base`, `cherry`, `diff` and `rev-list`) as child processes of the host,
  with the host user's credentials. The `repo_sync` tool additionally runs `clone`, `fetch`, `pull`,
  `ls-remote`, `remote update`, `submodule update`, `archive`, and `lfs` subcommands.
- It reads and writes files inside the repositories you allowlist.
- It reaches the network through git (SSH or HTTPS), using the host user's ssh keys or
  credential helper.
- It has **zero runtime dependencies** and no install scripts.

## Threat model

The allowlists (`repos` + `patterns` for repositories, `remotes` for remote names) are the
security boundary: a repository or remote that is not listed is refused. An agent with tool
access can therefore push arbitrary content **to the allowlisted repositories** — that is the
intended capability, and the reason you should allowlist documentation/knowledge repositories
rather than code you would not let an agent modify.

`repo_sync` separates transport from publishing:

- Source addresses for `clone` / `ls-remote` / `archive` are not allowlisted (except `ext::` / `fd::`
  protocols, which execute local commands and are refused). Clone and archive destinations must stay
  inside the session workspace.
- Transport destinations (`fetch` / `pull` / ...) may be the session workspace, `fetchRoots`, or the
  allowlisted repository roots. Transport **never** grants commit/push permission: `repo_push` still
  requires the repository to be in the allowlist.
- A repository outside `repos` / `patterns` / `trustedRepos` is untrusted content. Its hooks are bypassed
  (`core.hooksPath` points at an empty temp directory), its local config and `.gitmodules` are scanned for
  executable keys and refused if found, submodule recursion is off unless an explicit transport action
  requests it, and `ext::` / `fd::` protocols are disabled. Repositories in `repos` / `patterns` are trusted
  by default; `trustedRepos` explicitly trusts others. User-wide (global) git config and filters triggered
  by repository `.gitattributes` remain trusted host configuration.

The plugin never force-pushes, never rewrites remotes or git config, and only runs the fixed
subcommands listed above with argument arrays (no shell interpolation).

## Reporting a vulnerability

Please use GitHub's private vulnerability reporting on
<https://github.com/gaojie111119/dsh-repo-push/security/advisories/new>, or open an issue that
does not disclose the details. Reports are usually acknowledged within a few days.

## Supported versions

The latest published minor version receives fixes; there is no backport branch for older
releases.
