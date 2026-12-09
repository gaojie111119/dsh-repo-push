// 合并后校验：先 fetch --prune，再确认远端任务分支已删除、且已合入集成分支。
//
// 这是「移除工作树之前」的门禁：只更新远端跟踪引用与读取 refs，
// 不提交、不推送、不改工作树，也不删本地分支。调用方拿到 ok:true 后
// 才应执行 task-worktree.py remove 与 git branch -D。

import { classifyFailure, describeFailure, git } from './git.js'

/** 集成分支名只允许 git 分支的常见字符；挡住参数注入与明显非法的 ref。 */
const BASE_PATTERN = /^[A-Za-z0-9._/-]+$/

const METHOD_LABELS = Object.freeze({
  ancestor: '祖先关系（merge commit / fast-forward）',
  'patch-equivalent': '补丁等价（rebase / cherry-pick）',
  content: '内容已包含（squash 合并）',
})

/** prune 模式对比的集成分支：默认 main，显式传入时做白名单式字符校验。 */
export function resolveBase(requested) {
  if (requested !== undefined && requested !== null && typeof requested !== 'string') {
    throw new Error('base 必须是字符串。')
  }
  const base = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : 'main'
  const invalid = !BASE_PATTERN.test(base)
    || base.startsWith('-')
    || base.startsWith('/')
    || base.endsWith('/')
    || base.endsWith('.')
    || base.endsWith('.lock')
    || base.includes('..')
    || base.includes('//')
    || base.includes('@{')
  if (invalid) throw new Error(`base 不是合法的分支名：${base}`)
  return base
}

/**
 * prune 是纯校验模式：任何“提交 / 推送 / 换分支 / 镜像”的入参都会制造歧义，明确拒绝。
 * 与 mirror 的 assertMirrorArgs 同理，在跑任何 git 之前就失败。
 */
export function validatePruneArgs(args) {
  const rejected = []
  if (Array.isArray(args.paths) && args.paths.length > 0) rejected.push('paths')
  if (typeof args.message === 'string' && args.message.trim() !== '') rejected.push('message')
  if (args.mirror === true) rejected.push('mirror')
  if (typeof args.branch === 'string' && args.branch.trim() !== '') rejected.push('branch')
  if (args.push === true) rejected.push('push=true')
  if (rejected.length > 0) {
    throw new Error(`prune 只做合并校验，不接受 ${rejected.join(' / ')}；它不提交、不推送、不选分支。`)
  }
}

function tail(text, limit = 5) {
  return text
    .trim()
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .slice(-limit)
    .join('\n')
}

function pruneFailure(code, detail, extra = {}) {
  return {
    ok: false,
    action: 'failed',
    repo: extra.repo ?? '',
    branch: extra.branch ?? '',
    remote: extra.remote ?? '',
    base: extra.base ?? '',
    commit: '',
    pushed: false,
    upToDate: false,
    merged: false,
    remoteBranchRemoved: extra.remoteBranchRemoved === true,
    code,
    detail,
    output: extra.output ?? '',
  }
}

function verified(repo, branch, remote, base, method, output) {
  return {
    ok: true,
    action: 'prune-verified',
    repo,
    branch,
    remote,
    base,
    commit: '',
    pushed: false,
    upToDate: false,
    merged: true,
    remoteBranchRemoved: true,
    mergeMethod: method,
    code: 'ok',
    detail: `远端分支已移除；${branch} 已合并到 ${remote}/${base}（${METHOD_LABELS[method]}）。已满足移除工作树的条件（remove 仍会拒绝未提交改动）。`,
    output,
  }
}

/**
 * 校验一个任务分支是否已经「合并完成」：
 *   1. fetch --prune：更新远端跟踪引用，删掉远端已不存在的 origin/<branch>；
 *   2. 远端分支仍存在 → 失败（MR 未合并或服务端没删源分支）；
 *   3. 分支不在 <remote>/<base> 上 → 依次尝试补丁等价与内容包含两种判据。
 *
 * 为什么要后两种：merge commit / fast-forward 用祖先关系即可；rebase 合并看补丁等价；
 * squash 合并没有祖先关系，只能校验「分支改过的那些路径在 base 上内容一致」。
 * 内容判据偏保守：main 合并后又改过同一文件时会判失败，此时应人工确认而不是删树。
 */
export async function pruneRemote(repo, branch, options, runGit = git) {
  const { remote, base = 'main', gitOptions = {} } = options
  const fetch = await runGit(
    repo,
    ['fetch', '--prune', '--no-tags', remote, `+refs/heads/*:refs/remotes/${remote}/*`],
    gitOptions,
  )
  if (fetch.code !== 0) {
    return pruneFailure(classifyFailure(fetch), `prune 需要先 fetch --prune：${describeFailure(fetch)}`, {
      repo,
      branch,
      remote,
      base,
      output: tail(`${fetch.stdout}\n${fetch.stderr}`),
    })
  }
  const fetchOutput = tail(`${fetch.stdout}\n${fetch.stderr}`)

  const remoteBranchRef = `refs/remotes/${remote}/${branch}`
  const remoteBranch = await runGit(repo, ['show-ref', '--verify', '--quiet', remoteBranchRef], gitOptions)
  if (remoteBranch.code === 0) {
    return pruneFailure(
      'remote-branch-exists',
      `远端分支仍然存在：${remote}/${branch}；MR 可能未合并，或服务端没有删除源分支。`,
      { repo, branch, remote, base, output: fetchOutput },
    )
  }
  if (remoteBranch.code !== 1) {
    return pruneFailure(classifyFailure(remoteBranch), `读取远端分支失败：${describeFailure(remoteBranch)}`, {
      repo,
      branch,
      remote,
      base,
      output: fetchOutput,
    })
  }

  const baseRef = `refs/remotes/${remote}/${base}`
  const baseCheck = await runGit(repo, ['rev-parse', '--verify', '--quiet', baseRef], gitOptions)
  if (baseCheck.code !== 0) {
    return pruneFailure(
      'base-not-found',
      `找不到 ${remote}/${base}；确认 base（默认 main）是否正确，或先 fetch。`,
      { repo, branch, remote, base, remoteBranchRemoved: true, output: fetchOutput },
    )
  }

  const branchRef = `refs/heads/${branch}`
  const ancestor = await runGit(repo, ['merge-base', '--is-ancestor', branchRef, baseRef], gitOptions)
  if (ancestor.code === 0) return verified(repo, branch, remote, base, 'ancestor', fetchOutput)
  if (ancestor.code !== 1) {
    return pruneFailure(classifyFailure(ancestor), `判断合并状态失败：${describeFailure(ancestor)}`, {
      repo,
      branch,
      remote,
      base,
      remoteBranchRemoved: true,
      output: fetchOutput,
    })
  }

  // rebase / cherry-pick 合并：提交内容已在上游，但 SHA 不再是 base 的祖先。
  const cherry = await runGit(repo, ['cherry', baseRef, branchRef], gitOptions)
  if (cherry.code === 0) {
    const lines = cherry.stdout.split(/\r?\n/).filter((line) => line.trim() !== '')
    if (lines.length > 0 && lines.every((line) => line.startsWith('-'))) {
      return verified(repo, branch, remote, base, 'patch-equivalent', fetchOutput)
    }
  }

  // squash 合并：没有祖先关系、也没有补丁等价；校验分支改过的路径在 base 上内容一致。
  const mergeBase = await runGit(repo, ['merge-base', baseRef, branchRef], gitOptions)
  if (mergeBase.code !== 0) {
    return pruneFailure(
      'branch-not-merged',
      `无法定位 ${branch} 与 ${remote}/${base} 的公共祖先：${describeFailure(mergeBase)}`,
      { repo, branch, remote, base, remoteBranchRemoved: true, output: fetchOutput },
    )
  }
  const changed = await runGit(
    repo,
    ['diff', '--name-only', '--no-renames', '-z', mergeBase.stdout.trim(), branchRef],
    gitOptions,
  )
  if (changed.code !== 0) {
    return pruneFailure(classifyFailure(changed), `读取分支改动失败：${describeFailure(changed)}`, {
      repo,
      branch,
      remote,
      base,
      output: fetchOutput,
    })
  }
  const paths = changed.stdout.split('\0').filter(Boolean)
  if (paths.length === 0) return verified(repo, branch, remote, base, 'content', fetchOutput)

  const same = await runGit(repo, ['diff', '--quiet', baseRef, branchRef, '--', ...paths], gitOptions)
  if (same.code === 0) return verified(repo, branch, remote, base, 'content', fetchOutput)
  if (same.code !== 1) {
    return pruneFailure(classifyFailure(same), `比较分支内容失败：${describeFailure(same)}`, {
      repo,
      branch,
      remote,
      base,
      output: fetchOutput,
    })
  }

  const ahead = await runGit(repo, ['rev-list', '--count', `${baseRef}..${branchRef}`], gitOptions)
  const count = ahead.code === 0 ? ahead.stdout.trim() : '若干'
  return pruneFailure(
    'branch-not-merged',
    `分支还有 ${count} 个提交未进入 ${remote}/${base}（远端分支已删除，但内容不在 base 上）；不要移除工作树。`,
    { repo, branch, remote, base, remoteBranchRemoved: true, output: fetchOutput },
  )
}
