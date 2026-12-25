// 宿主侧 git 传输操作：clone / fetch / pull / ls-remote / remote / submodule / archive / lfs。
//
// 传输类操作在 Windows workspace-write 沙箱里同样因「无法为子进程创建管道 stdio」失败，
// 所以搬到宿主进程执行。提交/推送白名单仍是严格边界：不在白名单的仓库可以 clone/fetch，
// 但不能 commit/push；这类仓库默认按不可信内容处理，不执行仓库自身的 hooks/配置命令。

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertTransportAllowed,
  isWhitelisted,
  realOrResolved,
  resolveInsideWorkspace,
  resolveRemote,
  resolveRepo,
  sessionRoot,
} from './config.js'
import { classifyFailure, describeFailure, git, nativeSshPath } from './git.js'

export const TRANSPORT_ACTIONS = Object.freeze([
  'clone',
  'fetch',
  'pull',
  'hydrate',
  'ls-remote',
  'remote-update',
  'remote-prune',
  'submodule-update',
  'archive',
  'lfs-fetch',
  'lfs-pull',
  'lfs-push',
])

const OUTPUT_CAP = 64 * 1024

function tail(text) {
  const value = String(text ?? '').trim()
  return value.length > OUTPUT_CAP ? value.slice(value.length - OUTPUT_CAP) : value
}

function outputOf(result) {
  return tail(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)
}

export function failure(code, detail, extra = {}) {
  return {
    ok: false,
    action: 'failed',
    code,
    detail,
    repo: extra.repo ?? '',
    branch: extra.branch ?? '',
    remote: extra.remote ?? '',
    output: tail(extra.output ?? ''),
  }
}

function success(action, extra = {}) {
  const value = {
    ok: true,
    action,
    code: 'ok',
    repo: extra.repo ?? '',
    branch: extra.branch ?? '',
    remote: extra.remote ?? '',
    detail: extra.detail ?? '',
    output: tail(extra.output ?? ''),
  }
  if (extra.trusted !== undefined) value.trusted = extra.trusted === true
  return value
}

const isNonEmpty = (value) => typeof value === 'string' && value.trim() !== ''

/** 分支/ref 参数：拒绝以 `-` 开头和非法字符，避免被当成 git 选项。 */
export function validateRefName(raw, label = 'branch') {
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string') throw new Error(`${label} 必须是字符串。`)
  const value = raw.trim()
  if (value === '') return ''
  if (
    value.startsWith('-')
    || value.startsWith('/')
    || value.endsWith('/')
    || value.endsWith('.')
    || value.endsWith('.lock')
    || value === '@'
    || value.includes('..')
    || value.includes('@{')
    || /[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(value)
  ) {
    throw new Error(`${label} 不是合法的分支/ref 名：${raw}`)
  }
  return value
}

/** 源地址不设白名单，但 ext:: / fd:: 会在本地执行命令，必须拒绝。 */
export function validateSource(raw) {
  if (!isNonEmpty(raw)) throw new Error('source 不能为空。')
  const source = raw.trim()
  if (source.includes('\0')) throw new Error('source 不能包含 NUL。')
  if (/^(ext|fd)::/i.test(source)) throw new Error('不允许 ext:: / fd:: 传输协议（会执行本地命令）。')
  return source
}

let hooksDir
function emptyHooksPath() {
  if (hooksDir === undefined) {
    hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-repo-push-no-hooks-'))
    process.once('exit', () => {
      try { fs.rmSync(hooksDir, { recursive: true, force: true }) } catch { /* ignore */ }
    })
  }
  return hooksDir
}

function sshCommand() {
  // 不要在这里写绝对路径：Git for Windows 在 core.sshCommand 带路径（尤其正斜杠）时，
  // 部分克隆（--filter=blob:none）会在尾段异常断开。gitEnv() 已把 Windows 原生 OpenSSH
  // 所在目录放到 PATH 最前并用 GIT_SSH 兜底，直接用 `ssh` 即可。
  return 'ssh'
}

const FILTER_UNSUPPORTED_RE = /filtering not recognized by server|filter(?:ing)? (?:is )?not supported|does not support (?:the )?filter|filter.*not enabled|uploadpack\.allowfilter|unadvertised object|not our ref|unable to fetch|unable to read|promisor|lazy fetch|partial clone/i
const PARTIAL_TRANSFER_FAILED_RE = /unexpected disconnect while reading sideband|early eof|invalid index-pack output|remote end hung up unexpectedly|the remote end hung up|connection reset|broken pipe/i

function filterUnsupportedDetail(prefix, raw) {
  const extra = String(raw ?? '').trim()
  return `${prefix}：远端服务器需支持 Git 部分克隆（filter / uploadpack.allowFilter，以及按需拉取缺失 blob）；`
    + 'GitLab/GitHub 等需使用支持并开启该能力的服务端。'
    + '请升级或开启服务端配置，或去掉 partial 参数重新完整 clone。'
    + (extra ? ` 服务器输出：${extra}` : '')
}

function partialCloneFailedDetail(raw) {
  const extra = String(raw ?? '').trim()
  return '部分克隆传输中断：远端声明支持 filter 但过滤克隆未完成（可能是服务端 Git 过滤 pack 兼容问题、网络中断，或客户端 ssh 配置差异）；'
    + '请检查 GitLab/GitHub 等远端服务端版本与 uploadpack.allowFilter 配置、客户端 git/ssh 配置，或去掉 partial 重试完整克隆。'
    + (extra ? ` 服务器输出：${extra}` : '')
}

function cleanupPartialClone(dest, existedEmpty) {
  try {
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true })
    if (existedEmpty) fs.mkdirSync(dest, { recursive: true })
  } catch { /* ignore cleanup errors */ }
}

const MAX_PATHS_FILE = 8 * 1024 * 1024

function readPathsFile(argument, exec) {
  const file = resolveInsideWorkspace(argument, exec, 'pathsFile')
  let stat
  try {
    stat = fs.statSync(file)
  } catch {
    throw new Error(`pathsFile 不存在或无法读取：${argument}`)
  }
  if (!stat.isFile()) throw new Error(`pathsFile 不是普通文件：${argument}`)
  if (stat.size > MAX_PATHS_FILE) throw new Error(`pathsFile 过大（上限 8MB）：${argument}`)
  const paths = new Set()
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const value = raw.trim()
    if (value === '') continue
    if (value.includes('\0')) throw new Error('pathsFile 不能包含 NUL。')
    const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '')
    if (
      normalized.startsWith('/')
      || /^[A-Za-z]:/.test(normalized)
      || normalized.split('/').some((segment) => segment === '..' || segment === '')
    ) {
      throw new Error(`pathsFile 含非法相对路径：${raw}`)
    }
    paths.add(normalized)
  }
  if (paths.size === 0) throw new Error('pathsFile 为空（需要每行一个仓库内相对路径）。')
  return [...paths]
}

function parseMissingBatchCheck(output) {
  const missing = []
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const parts = trimmed.split(/\s+/)
    if (parts.length >= 2 && parts[1] === 'missing') missing.push(parts[0])
  }
  return missing
}

/** 校验并归一化显式传入的 SSH 私钥路径；只接受真实存在的普通文件。 */
export function resolveSshKey(raw, exec) {
  if (raw === undefined || raw === null) return ''
  if (typeof raw !== 'string') throw new Error('sshKey 必须是字符串。')
  let value = raw.trim()
  if (value === '') return ''
  if (/[\0\r\n]/.test(value)) throw new Error('sshKey 不能包含换行或 NUL。')
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(value === '~' ? 1 : 2))
  }
  const workspace = sessionRoot(exec)
  const candidate = path.isAbsolute(value)
    ? value
    : workspace ? path.resolve(workspace, value) : path.resolve(value)
  let real
  try {
    real = fs.realpathSync.native(candidate)
  } catch {
    throw new Error(`sshKey 不存在或无法读取：${raw}`)
  }
  let stat
  try {
    stat = fs.statSync(real)
  } catch {
    throw new Error(`sshKey 不存在或无法读取：${raw}`)
  }
  if (!stat.isFile()) throw new Error(`sshKey 不是普通文件：${raw}`)
  const normalized = real.replace(/\\/g, '/')
  if (/["'`$]/.test(normalized)) throw new Error('sshKey 路径包含不允许的字符。')
  return normalized
}

export function sshCommandWithKey(key = '') {
  const base = sshCommand()
  if (!key) return base
  return `${base} -i "${key}" -o IdentitiesOnly=yes -o BatchMode=yes`
}

const SSH_PIPE_FAILURE = /couldn't create signal pipe|cannot create standard input pipe|ssh variant 'simple'|unable to fork/i

/**
 * ssh 兜底的那次重试：只在 ssh 管道 / variant 类失败时，
 * 用 Windows 原生 OpenSSH（GIT_SSH 不带参数 + GIT_SSH_VARIANT=ssh，清掉 GIT_SSH_COMMAND）重试一次。
 */
export function isSshPipeFailure(result) {
  if (!result || result.code === 0) return false
  const text = `${result.stderr ?? ''}\n${result.stdout ?? ''}`
  if (/permission denied \(publickey\)|authentication failed/i.test(text)) return false
  return SSH_PIPE_FAILURE.test(text)
}

async function runNetwork(runGit, repo, args, gitOptions) {
  const first = await runGit(repo, args, gitOptions)
  if (!isSshPipeFailure(first)) return first
  const native = nativeSshPath()
  const extraEnv = {
    ...(gitOptions.extraEnv ?? {}),
    GIT_SSH_VARIANT: 'ssh',
    GIT_SSH_COMMAND: undefined,
  }
  if (native) extraEnv.GIT_SSH = native
  return runGit(repo, args, { ...gitOptions, extraEnv })
}

/** 不可信仓库/新建克隆统一使用的安全 git 配置前缀。 */
export function safeGitArgs(sshKey = '') {
  return [
    '-c', `core.hooksPath=${emptyHooksPath()}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'core.gitProxy=',
    '-c', 'core.pager=cat',
    '-c', 'core.editor=true',
    '-c', `core.sshCommand=${sshCommandWithKey(sshKey)}`,
    '-c', 'protocol.ext.allow=never',
    '-c', 'protocol.fd.allow=never',
  ]
}

const UNSAFE_CONFIG_PATTERNS = [
  /^core\.hookspath$/,
  /^core\.fsmonitor$/,
  /^core\.sshcommand$/,
  /^core\.gitproxy$/,
  /^core\.pager$/,
  /^core\.editor$/,
  /^core\.askpass$/,
  /^core\.attributesfile$/,
  /^core\.worktree$/,
  /^credential\./,
  /^filter\./,
  /^merge\..*\.driver$/,
  /^diff\..*\.(textconv|external|command)$/,
  /^difftool\./,
  /^mergetool\./,
  /^gpg(\..*)?\.program$/,
  /^remote\..*\.(uploadpack|proxy)$/,
  /^protocol\..*\.allow$/,
  /^include/,
]

/** 不可信仓库的本地配置里若出现可执行项，直接拒绝该仓库的传输操作。 */
export function findUnsafeConfigKey(entries) {
  for (const entry of entries) {
    const key = String(entry.key ?? '').toLowerCase()
    const value = String(entry.value ?? '')
    if (key.startsWith('submodule.') && key.endsWith('.update')) {
      if (value.trim().startsWith('!')) return entry.key
      continue
    }
    if (UNSAFE_CONFIG_PATTERNS.some((pattern) => pattern.test(key))) return entry.key
  }
  return undefined
}

export function parseConfigList(output) {
  const entries = []
  for (const record of String(output ?? '').split('\0')) {
    if (record === '') continue
    const index = record.indexOf('\n')
    const key = index === -1 ? record : record.slice(0, index)
    const value = index === -1 ? '' : record.slice(index + 1)
    entries.push({ key, value })
  }
  return entries
}

async function readConfigFile(file, cwd, prefix, gitOptions, runGit) {
  if (!fs.existsSync(file)) return { entries: [] }
  const result = await runGit(cwd, [...prefix, 'config', '--file', file, '--no-includes', '--null', '--list'], gitOptions)
  if (result.code !== 0) {
    return { failure: failure(classifyFailure(result), `读取 git 配置失败：${describeFailure(result)}`, { output: result.stderr }) }
  }
  return { entries: parseConfigList(result.stdout) }
}

async function checkUntrustedRepo(root, action, gitOptions, runGit, prefix) {
  const dir = await runGit(root, [...prefix, 'rev-parse', '--absolute-git-dir'], gitOptions)
  if (dir.code !== 0) {
    return failure(classifyFailure(dir), `不是 git 仓库或无法读取：${describeFailure(dir)}`, { repo: root })
  }
  const gitDir = dir.stdout.trim()
  const config = await readConfigFile(path.join(gitDir, 'config'), root, prefix, gitOptions, runGit)
  if (config.failure) return { ...config.failure, repo: root }
  const unsafe = findUnsafeConfigKey(config.entries)
  if (unsafe !== undefined) {
    return failure(
      'untrusted-config',
      `不可信仓库的本地 git 配置含可执行项：${unsafe}（把仓库加入 repos / trustedRepos 后可用）`,
      { repo: root },
    )
  }
  if (action === 'submodule-update') {
    const modulesFile = path.join(root, '.gitmodules')
    const modules = await readConfigFile(modulesFile, root, prefix, gitOptions, runGit)
    if (modules.failure) return { ...modules.failure, repo: root }
    const bad = findUnsafeConfigKey(modules.entries)
    if (bad !== undefined) {
      return failure(
        'untrusted-config',
        `不可信的 .gitmodules 含自定义更新命令：${bad}（把仓库加入 repos / trustedRepos 后可用）`,
        { repo: root },
      )
    }
  }
  return undefined
}

async function prepareRepo(args, exec, config, action, gitOptions, runGit, sshKey = '') {
  const repo = resolveRepo(args.repo, exec, config)
  const top = await runGit(repo, ['rev-parse', '--show-toplevel'], gitOptions)
  if (top.code !== 0) {
    return { failure: failure(classifyFailure(top), `不是 git 仓库或无法读取：${describeFailure(top)}`, { repo }) }
  }
  const root = realOrResolved(top.stdout.trim() === '' ? repo : top.stdout.trim())
  const access = assertTransportAllowed(root, config, exec)
  if (action === 'lfs-push') {
    if (!isWhitelisted(root, config, exec)) throw new Error('lfs-push 需要仓库在白名单内。')
    if (config.allowPush === false) throw new Error('lfs-push 需要 allowPush=true；当前配置禁止推送。')
  }
  // 显式 sshKey 对受信仓库也要覆盖其自身配置；不可信仓库则并入安全前缀。
  const keyArgs = sshKey ? ['-c', `core.sshCommand=${sshCommandWithKey(sshKey)}`] : []
  const prefix = access.trusted ? keyArgs : safeGitArgs(sshKey)
  if (!access.trusted) {
    const blocked = await checkUntrustedRepo(root, action, gitOptions, runGit, prefix)
    if (blocked) return { failure: blocked }
  }
  return { repo: root, trusted: access.trusted, prefix }
}

function parsePrune(value) {
  if (value === undefined) return false
  if (typeof value !== 'boolean') throw new Error('prune 必须是布尔值。')
  return value
}

function defaultCloneDir(source) {
  const withoutQuery = source.replace(/[?#].*$/, '')
  let name = withoutQuery.replace(/[\\/]+$/, '').replace(/\.git$/i, '')
  const parts = name.split(/[\\/:]+/).filter(Boolean)
  name = parts.length > 0 ? parts[parts.length - 1] : ''
  name = name.replace(/[<>:"|?*\x00-\x1f]/g, '-')
  if (name === '' || name === '.' || name === '..') throw new Error('无法从 source 推断 clone 目标，请传 dest。')
  return name
}

export function createProgressTap(onProgress) {
  let carry = ''
  return (text, stream) => {
    if (stream !== 'stderr' || typeof onProgress !== 'function') return
    const cleaned = String(text).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    const parts = (carry + cleaned).split(/\r|\n/)
    carry = parts.pop() ?? ''
    for (const rawLine of parts) {
      const line = rawLine.trim()
      if (line === '') continue
      try { onProgress(line) } catch { /* ignore */ }
    }
  }
}

/**
 * 执行一个传输动作。options: { signal, onProgress, timeoutMs }；
 * deps.runGit 可注入假实现（测试不 spawn 子进程）。
 */
export async function runTransport(args, exec, config, options = {}, deps = {}) {
  const input = args ?? {}
  const action = typeof input.action === 'string' ? input.action.trim() : ''
  if (!TRANSPORT_ACTIONS.includes(action)) {
    throw new Error(`action 必须是 ${TRANSPORT_ACTIONS.join(' / ')} 之一。`)
  }
  const runGit = deps.runGit ?? git
  const gitOptions = {
    gitPath: config.gitPath,
    timeoutMs: options.timeoutMs ?? config.timeoutMs,
    signal: options.signal,
    onData: createProgressTap(options.onProgress),
  }
  const report = (line) => {
    if (typeof options.onProgress !== 'function') return
    try { options.onProgress(line) } catch { /* ignore */ }
  }
  const workspace = sessionRoot(exec) ?? process.cwd()
  const sshKey = resolveSshKey(input.sshKey, exec)

  if (action === 'ls-remote') {
    const source = validateSource(input.source)
    const branch = validateRefName(input.branch, 'branch')
    report(`ls-remote ${source}${branch ? ` ${branch}` : ''}`)
    const result = await runNetwork(runGit, workspace, [
      ...safeGitArgs(sshKey),
      'ls-remote',
      '--',
      source,
      ...(branch ? [branch] : []),
    ], gitOptions)
    if (result.code !== 0) {
      return failure(classifyFailure(result), `git ls-remote 失败：${describeFailure(result)}`, { output: outputOf(result) })
    }
    const output = outputOf(result)
    const count = output === '' ? 0 : output.split(/\r?\n/).filter(Boolean).length
    return success('ls-remote', { detail: `读取远端引用成功（${count} 条）`, output })
  }

  if (action === 'clone') {
    const source = validateSource(input.source)
    if (input.partial !== undefined && typeof input.partial !== 'boolean') throw new Error('partial 必须是布尔值。')
    if (input.singleBranch !== undefined && typeof input.singleBranch !== 'boolean') throw new Error('singleBranch 必须是布尔值。')
    const partial = input.partial === true
    const singleBranch = input.singleBranch === true
    const destArg = isNonEmpty(input.dest) ? input.dest : defaultCloneDir(source)
    const dest = resolveInsideWorkspace(destArg, exec, 'dest')
    let existedEmpty = false
    if (fs.existsSync(dest)) {
      const stat = fs.statSync(dest)
      if (!stat.isDirectory()) {
        throw new Error(`clone 目标已存在且不是目录：${dest}`)
      }
      if (fs.readdirSync(dest).length > 0) {
        if (fs.existsSync(path.join(dest, '.git'))) {
          const root = realOrResolved(dest)
          const trusted = isWhitelisted(root, config, exec)
          const head = await runGit(root, [...safeGitArgs(), 'log', '-1', '--oneline'], gitOptions)
          const branchResult = await runGit(root, [...safeGitArgs(), 'rev-parse', '--abbrev-ref', 'HEAD'], gitOptions)
          const headLine = head.code === 0 ? head.stdout.trim() : ''
          const branchName = branchResult.code === 0 ? branchResult.stdout.trim() : ''
          return success('exists', {
            repo: root,
            branch: branchName === 'HEAD' ? '' : branchName,
            trusted,
            detail: `目标已存在，跳过 clone${headLine ? `；HEAD: ${headLine}` : ''}`,
            output: headLine,
          })
        }
        throw new Error(`clone 目标已存在且非空：${dest}`)
      }
      existedEmpty = true
    }
    const branch = validateRefName(input.branch, 'branch')
    report(`clone${partial ? ' --partial' : ''}${singleBranch ? ' --single-branch' : ''} ${source} -> ${dest}`)
    const result = await runNetwork(runGit, workspace, [
      ...safeGitArgs(sshKey),
      'clone',
      '--progress',
      '--no-recurse-submodules',
      ...(partial ? ['--filter=blob:none', '--no-checkout'] : []),
      ...(singleBranch ? ['--single-branch'] : []),
      ...(branch ? ['--branch', branch] : []),
      '--',
      source,
      dest,
    ], gitOptions)
    const cloneText = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
    if (result.code !== 0) {
      if (partial) cleanupPartialClone(dest, existedEmpty)
      if (partial && FILTER_UNSUPPORTED_RE.test(cloneText)) {
        return failure('filter-unsupported', filterUnsupportedDetail('部分克隆失败', describeFailure(result)), {
          repo: dest,
          branch: branch ?? '',
          output: outputOf(result),
        })
      }
      if (partial && PARTIAL_TRANSFER_FAILED_RE.test(cloneText)) {
        return failure('partial-clone-failed', partialCloneFailedDetail(describeFailure(result)), {
          repo: dest,
          branch: branch ?? '',
          output: outputOf(result),
        })
      }
      return failure(classifyFailure(result), `git clone 失败：${describeFailure(result)}`, {
        repo: dest,
        branch: branch ?? '',
        output: outputOf(result),
      })
    }
    if (partial) {
      const promisor = await runGit(dest, [...safeGitArgs(sshKey), 'config', '--get', 'remote.origin.promisor'], gitOptions)
      const filterCfg = await runGit(dest, [...safeGitArgs(sshKey), 'config', '--get', 'remote.origin.partialclonefilter'], gitOptions)
      const applied = promisor.code === 0 && promisor.stdout.trim().toLowerCase() === 'true'
        && filterCfg.code === 0 && filterCfg.stdout.trim().toLowerCase() === 'blob:none'
      if (FILTER_UNSUPPORTED_RE.test(cloneText) || !applied) {
        cleanupPartialClone(dest, existedEmpty)
        return failure('filter-unsupported', filterUnsupportedDetail('部分克隆未生效', cloneText.trim()), {
          repo: dest,
          branch: branch ?? '',
          output: outputOf(result),
        })
      }
    }
    const root = realOrResolved(dest)
    const trusted = isWhitelisted(root, config, exec)
    const head = await runGit(root, [...safeGitArgs(), 'rev-parse', '--abbrev-ref', 'HEAD'], gitOptions)
    const current = head.code === 0 ? head.stdout.trim() : (branch ?? '')
    return success('cloned', {
      repo: root,
      branch: current === 'HEAD' ? '' : current,
      trusted,
      detail: `${partial ? '已部分克隆（blob:none，未检出工作树）到' : '已克隆到'} ${root}${trusted ? '' : '（不在白名单，不能提交推送）'}`,
      output: outputOf(result),
    })
  }

  if (action === 'archive') {
    const source = validateSource(input.source)
    const ref = validateRefName(input.branch, 'ref') || 'HEAD'
    const dest = resolveInsideWorkspace(input.dest, exec, 'dest')
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    report(`archive ${source} ${ref} -> ${dest}`)
    const result = await runNetwork(runGit, workspace, [
      ...safeGitArgs(sshKey),
      'archive',
      `--remote=${source}`,
      `--output=${dest}`,
      ref,
    ], gitOptions)
    if (result.code !== 0) {
      return failure(classifyFailure(result), `git archive 失败：${describeFailure(result)}`, {
        repo: dest,
        branch: ref,
        output: outputOf(result),
      })
    }
    return success('archived', {
      repo: dest,
      branch: ref,
      detail: `已导出 ${ref} 到 ${dest}`,
      output: outputOf(result),
    })
  }

  const prepared = await prepareRepo(input, exec, config, action, gitOptions, runGit, sshKey)
  if (prepared.failure) return prepared.failure
  const { repo, trusted, prefix } = prepared

  if (action === 'hydrate') {
    const pathsArg = isNonEmpty(input.pathsFile) ? input.pathsFile : ''
    if (!pathsArg) throw new Error('hydrate 需要 pathsFile（每行一个仓库内相对路径）。')
    const paths = readPathsFile(pathsArg, exec)
    const wanted = new Set(paths)
    const ref = validateRefName(input.branch, 'branch') || 'HEAD'
    const resolved = await runGit(repo, [...prefix, 'rev-parse', '--verify', `${ref}^{commit}`], gitOptions)
    if (resolved.code !== 0) {
      return failure(classifyFailure(resolved), `无法解析 hydrate 的 commit/ref：${describeFailure(resolved)}`, {
        repo,
        branch: ref,
        output: tail(resolved.stderr),
      })
    }
    const commit = resolved.stdout.trim()
    const ls = await runGit(repo, [...prefix, 'ls-tree', '-r', '-z', '--full-tree', commit], {
      ...gitOptions,
      outputLimit: 16 * 1024 * 1024,
    })
    if (ls.code !== 0) {
      return failure(classifyFailure(ls), `读取 commit 树失败：${describeFailure(ls)}`, {
        repo,
        branch: commit,
        output: tail(ls.stderr),
      })
    }
    const matched = new Map()
    for (const record of String(ls.stdout ?? '').split('\0')) {
      if (record === '') continue
      const tab = record.indexOf('\t')
      if (tab < 0) continue
      const meta = record.slice(0, tab).split(' ')
      const rel = record.slice(tab + 1)
      if (meta.length >= 3 && meta[1] === 'blob' && wanted.has(rel)) matched.set(rel, meta[2])
    }
    if (matched.size === 0) {
      return failure('path-not-matched', `pathsFile 中没有任何路径出现在 commit ${commit.slice(0, 10)} 中。`, {
        repo,
        branch: commit,
      })
    }
    const shas = [...new Set(matched.values())]
    const batchInput = `${shas.join('\n')}\n`
    const checked = await runGit(repo, [...prefix, 'cat-file', '--batch-check'], {
      ...gitOptions,
      input: batchInput,
      extraEnv: { GIT_NO_LAZY_FETCH: '1' },
    })
    if (checked.code !== 0) {
      return failure(classifyFailure(checked), `检查本地 blob 失败：${describeFailure(checked)}`, {
        repo,
        branch: commit,
        output: tail(checked.stderr),
      })
    }
    const missing = parseMissingBatchCheck(checked.stdout)
    if (missing.length === 0) {
      return success('hydrated', {
        repo,
        branch: commit,
        trusted,
        detail: `所需 blob 均已在本地（${shas.length} 个，未联网）`,
      })
    }
    const promisor = await runGit(repo, [...prefix, 'config', '--get', 'remote.origin.promisor'], gitOptions)
    if (promisor.code !== 0 || promisor.stdout.trim().toLowerCase() !== 'true') {
      return failure(
        'hydrate-unsupported',
        '仓库未启用部分克隆（remote.origin.promisor != true），无法按需补齐缺失 blob；请用 partial=true 重新 clone，或恢复完整对象库。',
        { repo, branch: commit },
      )
    }
    report(`hydrate ${missing.length} blobs @ ${commit.slice(0, 10)}`)
    const lazy = await runGit(repo, [...prefix, 'cat-file', '--batch'], {
      ...gitOptions,
      input: `${missing.join('\n')}\n`,
      extraEnv: { GIT_NO_LAZY_FETCH: undefined },
    })
    const again = await runGit(repo, [...prefix, 'cat-file', '--batch-check'], {
      ...gitOptions,
      input: `${missing.join('\n')}\n`,
      extraEnv: { GIT_NO_LAZY_FETCH: '1' },
    })
    const still = parseMissingBatchCheck(again.stdout)
    const failureText = `${lazy.stderr ?? ''}\n${again.stderr ?? ''}`
    if (lazy.code !== 0 || again.code !== 0 || still.length > 0) {
      const code = lazy.code !== 0 ? classifyFailure(lazy) : classifyFailure(again)
      if (['auth', 'network', 'timeout', 'spawn-failed', 'aborted'].includes(code)) {
        return failure(code, `补齐缺失 blob 失败：${describeFailure(lazy.code !== 0 ? lazy : again)}`, {
          repo,
          branch: commit,
          output: tail(failureText),
        })
      }
      if (still.length > 0 || FILTER_UNSUPPORTED_RE.test(failureText)) {
        return failure(
          'filter-unsupported',
          filterUnsupportedDetail(`仍有 ${still.length || missing.length} 个 blob 未补齐`, failureText.trim()),
          { repo, branch: commit, output: tail(failureText) },
        )
      }
      return failure('hydrate-failed', `补齐缺失 blob 失败：${describeFailure(lazy)}`, {
        repo,
        branch: commit,
        output: tail(failureText),
      })
    }
    return success('hydrated', {
      repo,
      branch: commit,
      trusted,
      detail: `已补齐 ${missing.length} 个缺失 blob（commit ${commit.slice(0, 10)}，${matched.size} 个路径）`,
      output: tail(lazy.stderr ?? ''),
    })
  }

  if (action === 'submodule-update') {
    report('submodule update --init --recursive')
    const result = await runNetwork(runGit, repo, [
      ...prefix,
      'submodule',
      'update',
      '--init',
      '--recursive',
    ], gitOptions)
    if (result.code !== 0) {
      return failure(classifyFailure(result), `git submodule update 失败：${describeFailure(result)}`, {
        repo,
        output: outputOf(result),
      })
    }
    return success('submodules-updated', {
      repo,
      trusted,
      detail: '子模块已更新',
      output: outputOf(result),
    })
  }

  const remote = resolveRemote(input.remote, config)

  if (action === 'fetch') {
    const branch = validateRefName(input.branch, 'branch')
    const prune = parsePrune(input.prune)
    report(`fetch ${remote}${branch ? ` ${branch}` : ''}`)
    const result = await runNetwork(runGit, repo, [
      ...prefix,
      'fetch',
      '--progress',
      '--no-tags',
      ...(prune ? ['--prune'] : []),
      ...(trusted ? [] : ['--upload-pack=git-upload-pack']),
      remote,
      ...(branch ? [branch] : []),
    ], gitOptions)
    if (result.code !== 0) {
      return failure(classifyFailure(result), `git fetch 失败：${describeFailure(result)}`, {
        repo,
        remote,
        branch,
        output: outputOf(result),
      })
    }
    return success('fetched', {
      repo,
      remote,
      branch,
      trusted,
      detail: `已 fetch ${remote}${branch ? ` ${branch}` : ''}`,
      output: outputOf(result),
    })
  }

  if (action === 'pull') {
    let branch = validateRefName(input.branch, 'branch')
    if (branch === '') {
      const head = await runGit(repo, [...prefix, 'rev-parse', '--abbrev-ref', 'HEAD'], gitOptions)
      if (head.code !== 0) {
        return failure(classifyFailure(head), `读取分支失败：${describeFailure(head)}`, { repo })
      }
      branch = head.stdout.trim()
      if (branch === 'HEAD' || branch === '') {
        return failure('detached-head', '当前处于 detached HEAD，先切到分支再 pull。', { repo })
      }
    }
    report(`pull ${remote} ${branch}`)
    const fetched = await runNetwork(runGit, repo, [
      ...prefix,
      'fetch',
      '--progress',
      '--no-tags',
      ...(trusted ? [] : ['--upload-pack=git-upload-pack']),
      remote,
      branch,
    ], gitOptions)
    if (fetched.code !== 0) {
      return failure(classifyFailure(fetched), `git fetch 失败：${describeFailure(fetched)}`, {
        repo,
        remote,
        branch,
        output: outputOf(fetched),
      })
    }
    const counts = await runGit(repo, [...prefix, 'rev-list', '--left-right', '--count', 'HEAD...FETCH_HEAD'], gitOptions)
    if (counts.code !== 0) {
      return failure(classifyFailure(counts), `比较远端失败：${describeFailure(counts)}`, {
        repo,
        remote,
        branch,
        output: outputOf(counts),
      })
    }
    const [aheadText, behindText] = counts.stdout.trim().split(/\s+/)
    const ahead = Number(aheadText) || 0
    const behind = Number(behindText) || 0
    if (behind === 0) {
      return success('pulled', {
        repo,
        remote,
        branch,
        trusted,
        detail: '远端已是最新',
        output: outputOf(fetched),
      })
    }
    const mode = config.sync === 'rebase' ? 'rebase' : 'ff-only'
    if (mode === 'ff-only') {
      if (ahead > 0) {
        return failure(
          'non-fast-forward',
          `远端已前进 ${behind} 个提交，本地还有 ${ahead} 个未推提交；sync=ff-only 不改历史，请改用 sync=rebase 或人工处理。`,
          { repo, remote, branch },
        )
      }
      report('merge --ff-only FETCH_HEAD')
      const merged = await runGit(repo, [...prefix, 'merge', '--ff-only', 'FETCH_HEAD'], gitOptions)
      if (merged.code !== 0) {
        return failure(classifyFailure(merged), `git merge --ff-only 失败：${describeFailure(merged)}`, {
          repo,
          remote,
          branch,
          output: outputOf(merged),
        })
      }
      return success('pulled', {
        repo,
        remote,
        branch,
        trusted,
        detail: `已快进 ${behind} 个提交`,
        output: outputOf(merged),
      })
    }
    report('rebase FETCH_HEAD')
    const rebased = await runGit(repo, [
      ...prefix,
      '-c',
      'rebase.autoStash=true',
      'rebase',
      'FETCH_HEAD',
    ], gitOptions)
    if (rebased.code !== 0) {
      const aborted = await runGit(repo, [...prefix, 'rebase', '--abort'], gitOptions)
      const recovered = aborted.code === 0 ? '已 abort，仓库回到 rebase 之前' : 'abort 也失败了，需要人工处理'
      return failure('rebase-conflict', `git rebase 冲突（${recovered}）：${describeFailure(rebased)}`, {
        repo,
        remote,
        branch,
        output: outputOf(rebased),
      })
    }
    return success('pulled', {
      repo,
      remote,
      branch,
      trusted,
      detail: `已 rebase 到远端（${behind} 个提交）`,
      output: outputOf(rebased),
    })
  }

  if (action === 'remote-update' || action === 'remote-prune') {
    const prune = action === 'remote-prune' || parsePrune(input.prune)
    report(`${action} ${remote}`)
    const result = await runNetwork(runGit, repo, [
      ...prefix,
      'remote',
      'update',
      ...(prune ? ['--prune'] : []),
      remote,
    ], gitOptions)
    if (result.code !== 0) {
      return failure(classifyFailure(result), `git remote update 失败：${describeFailure(result)}`, {
        repo,
        remote,
        output: outputOf(result),
      })
    }
    return success(prune ? 'remote-pruned' : 'remote-updated', {
      repo,
      remote,
      trusted,
      detail: prune ? `已更新并清理 ${remote}` : `已更新 ${remote}`,
      output: outputOf(result),
    })
  }

  const lfsArgs = {
    'lfs-fetch': ['lfs', 'fetch', remote],
    'lfs-pull': ['lfs', 'pull', remote],
    'lfs-push': ['lfs', 'push', '--all', remote],
  }[action]
  if (lfsArgs) {
    report(`${action} ${remote}`)
    const result = await runNetwork(runGit, repo, [...prefix, ...lfsArgs], gitOptions)
    if (result.code !== 0) {
      return failure(classifyFailure(result), `git ${lfsArgs.join(' ')} 失败：${describeFailure(result)}`, {
        repo,
        remote,
        output: outputOf(result),
      })
    }
    const names = { 'lfs-fetch': 'lfs-fetched', 'lfs-pull': 'lfs-pulled', 'lfs-push': 'lfs-pushed' }
    return success(names[action], {
      repo,
      remote,
      trusted,
      detail: `已执行 git ${lfsArgs.join(' ')}`,
      output: outputOf(result),
    })
  }

  throw new Error(`未实现的动作：${action}`)
}
