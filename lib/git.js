// 宿主进程内的 git 调用封装。
//
// 为什么需要它：Windows 下 DSH 用「受限令牌 + Low 完整性 + write-restricted SID」隔离子进程，
// 受限进程无法为子进程创建管道 stdio（命名管道的 client 端拿不到 restricting SID 授权），
// 于是 git 给 ssh.exe / git-remote-https / git-receive-pack 建 stdin 管道时失败：
//   error: cannot create standard input pipe for ...\ssh.exe: Permission denied
//   fatal: unable to fork
// 这与 SSH、远端、认证都无关，换 https 一样失败；本地 add/commit 不受影响。
// 本模块的调用发生在 DSH 宿主进程里，不经过沙箱 seam，所以管道可用。

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const OUTPUT_LIMIT = 256 * 1024

/**
 * 执行一个子进程并收集输出。宿主进程里管道可用，因此统一用 pipe stdio。
 * @returns {Promise<{code:number|null,stdout:string,stderr:string,timedOut:boolean,spawnError?:string}>}
 */
export function runProcess(file, args, options = {}) {
  const { cwd, env, timeoutMs = 120_000, input, signal, onData, outputLimit = OUTPUT_LIMIT } = options
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: true })
      return
    }
    let child
    try {
      child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, spawnError: String(error?.message ?? error) })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false

    const append = (buffer, chunk) => {
      const next = buffer + chunk.toString('utf8')
      return next.length > outputLimit ? next.slice(next.length - outputLimit) : next
    }

    const emit = (chunk, stream) => {
      if (typeof onData !== 'function') return
      try {
        onData(chunk.toString('utf8'), stream)
      } catch {
        // 进度回调不能影响 git 进程本身。
      }
    }

    child.stdout.on('data', (chunk) => { stdout = append(stdout, chunk); emit(chunk, 'stdout') })
    child.stderr.on('data', (chunk) => { stderr = append(stderr, chunk); emit(chunk, 'stderr') })

    let timer
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true
        child.kill()
      }, timeoutMs)
    }

    const onAbort = () => {
      aborted = true
      child.kill()
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== undefined) clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    child.on('error', (error) => finish({ code: null, stdout, stderr, timedOut, aborted, spawnError: String(error?.message ?? error) }))
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut, aborted }))

    if (input !== undefined && input !== null) child.stdin.end(String(input), 'utf8')
    else child.stdin.end()
  })
}

/** 组装 git 运行环境：强制原生 OpenSSH，禁止交互式提示。 */
export function gitEnv(overrides = {}) {
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_PAGER: 'cat',
    GIT_EDITOR: 'true',
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined || value === null) delete env[key]
    else env[key] = value
  }
  // Windows 上统一用原生 OpenSSH：GIT_SSH 不带参数、显式 variant=ssh。
  // GIT_SSH_COMMAND 会压过 core.sshCommand / GIT_SSH，带参数时会触发 ssh variant 'simple'。
  const nativeSsh = nativeSshPath()
  if (nativeSsh) {
    env.GIT_SSH = nativeSsh
    env.GIT_SSH_VARIANT = 'ssh'
    delete env.GIT_SSH_COMMAND
    // 让 `ssh`（core.sshCommand=ssh）也优先解析到原生 OpenSSH；core.sshCommand 里写绝对路径
    // 会在 Git for Windows 的部分克隆（--filter=blob:none）尾段触发异常断开。
    const dir = path.dirname(nativeSsh)
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH'
    const current = env[pathKey] ?? ''
    const dirs = current.split(';').map((item) => item.toLowerCase())
    if (!dirs.includes(dir.toLowerCase())) env[pathKey] = current ? `${dir};${current}` : dir
  } else if (env.GIT_SSH) {
    env.GIT_SSH_VARIANT = env.GIT_SSH_VARIANT ?? 'ssh'
  }
  return env
}

/** Windows 原生 OpenSSH 路径；不存在（或非 Windows）时返回空串。 */
export function nativeSshPath(env = process.env) {
  if (process.platform !== 'win32' || !env.SystemRoot) return ''
  const ssh = path.join(env.SystemRoot, 'System32', 'OpenSSH', 'ssh.exe')
  try {
    return fs.statSync(ssh).isFile() ? ssh : ''
  } catch {
    return ''
  }
}

function listDirs(dir) {
  try {
    return fs.readdirSync(dir).sort().reverse()
  } catch {
    return []
  }
}

/** Windows 客户端自带 git 的探测顺序：只认、不装（Fork / GitHub Desktop / 常规安装位置）。 */
export function findFallbackGit(env = process.env) {
  if (process.platform !== 'win32') return undefined
  const candidates = []
  if (env.LOCALAPPDATA) {
    const forkRoot = path.join(env.LOCALAPPDATA, 'Fork', 'gitInstance')
    for (const version of listDirs(forkRoot)) {
      candidates.push(path.join(forkRoot, version, 'cmd', 'git.exe'))
    }
    const desktopRoot = path.join(env.LOCALAPPDATA, 'GitHubDesktop')
    for (const app of listDirs(desktopRoot)) {
      if (app.startsWith('app-')) {
        candidates.push(path.join(desktopRoot, app, 'resources', 'app', 'git', 'cmd', 'git.exe'))
      }
    }
    candidates.push(path.join(env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe'))
  }
  if (env.ProgramFiles) candidates.push(path.join(env.ProgramFiles, 'Git', 'cmd', 'git.exe'))
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate
    } catch { /* try next */ }
  }
  return undefined
}

/** 一次 git 调用；cwd 固定为仓库根，避免 -C 与相对路径的歧义。 */
export async function git(repo, args, options = {}) {
  const { gitPath = 'git', timeoutMs, input, extraEnv, signal, onData, outputLimit } = options
  const runOptions = {
    cwd: repo,
    env: gitEnv(extraEnv),
    timeoutMs,
    input,
    signal,
    onData,
    outputLimit,
  }
  let result = await runProcess(gitPath, args, runOptions)
  if (result.spawnError && gitPath === 'git') {
    const fallback = findFallbackGit()
    if (fallback) result = await runProcess(fallback, args, runOptions)
  }
  return result
}

/** 失败时给出人类可读的一行摘要。 */
export function describeFailure(result) {
  if (result.spawnError) return `无法启动 git：${result.spawnError}`
  if (result.aborted) return 'git 已中止'
  if (result.timedOut) return 'git 执行超时'
  const text = (result.stderr || result.stdout || '').trim()
  return text === '' ? `git 退出码 ${result.code}` : text.split(/\r?\n/).slice(-3).join(' / ')
}

/** 把常见 git 错误归类成稳定代码，便于调用方决策。 */
export function classifyFailure(result) {
  const text = `${result.stderr}\n${result.stdout}`.toLowerCase()
  if (result.spawnError) return 'spawn-failed'
  if (result.timedOut) return 'timeout'
  if (result.aborted) return 'aborted'
  if (/permission denied \(publickey|authentication failed|could not read from remote repository/.test(text)) return 'auth'
  if (/could not resolve host|connection (?:timed out|refused|reset)|network is unreachable|failed to connect/.test(text)) return 'network'
  if (/non-fast-forward|\[rejected\]|fetch first|updates were rejected/.test(text)) return 'non-fast-forward'
  if (/pathspec .* did not match/.test(text)) return 'path-not-matched'
  if (/not a git repository/.test(text)) return 'not-a-repo'
  return 'git-failed'
}
