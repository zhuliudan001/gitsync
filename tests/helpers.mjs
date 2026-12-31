import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const SYNC_SCRIPT_PATH = path.join(PROJECT_ROOT, 'scripts', 'sync.sh');
export const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'gitsync.mjs');

export function findGitBash() {
  if (process.platform !== 'win32') return 'bash';
  const execRes = spawnSync('git', ['--exec-path'], { encoding: 'utf8' });
  const candidates = [];
  if (!execRes.error && execRes.status === 0 && execRes.stdout) {
    const execPath = execRes.stdout.trim();
    candidates.push(path.resolve(execPath, '../../../bin/bash.exe'));
  }
  const whereGit = spawnSync('where', ['git.exe'], { encoding: 'utf8' });
  if (!whereGit.error && whereGit.status === 0) {
    const firstGit = whereGit.stdout.split(/\r?\n/)[0].trim();
    if (firstGit) {
      candidates.push(path.resolve(path.dirname(firstGit), '../bin/bash.exe'));
    }
  }
  candidates.push('C:\\Program Files\\Git\\bin\\bash.exe');
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  throw new Error(`未找到 Git for Windows 的 Git Bash（已检查：${candidates.join(', ')}）。为避免调用 WSL bash，不会回退到 System32/bash.exe。`);
}

export function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

export function run(cmd, args, options = {}) {
  const r = spawnSync(cmd, args, {
    encoding: 'utf8',
    timeout: 60000,
    ...options,
    // 固定 C locale：Git 的冲突/错误文本会随系统语言本地化，测试断言依赖英文输出。
    env: { ...process.env, LC_ALL: 'C', LANG: 'C', ...options.env },
  });
  return {
    code: r.status === null ? (r.error ? 1 : -1) : r.status,
    stdout: r.stdout || '',
    stderr: r.stderr || '',
    error: r.error || null,
  };
}

export function git(cwd, args, extraEnv = {}) {
  const r = run('git', [
    '-c', 'commit.gpgsign=false',
    '-c', 'tag.gpgsign=false',
    '-c', 'user.name=Test User',
    '-c', 'user.email=test@example.com',
    '-c', 'init.defaultBranch=main',
    '-C', cwd,
    ...args,
  ], { env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: path.join(os.tmpdir(), 'gitsync-empty-nonexistent-gitconfig'), ...extraEnv } });
  if (r.code !== 0) {
    throw new Error(`git ${args.join(' ')} failed (code=${r.code}):\n${r.stdout}\n${r.stderr}`);
  }
  return r.stdout.trim();
}

export function makeTempDir(prefix = 'gitsync-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir) {
  // 并发跑用例时会同时删除多个临时目录，容器/文件系统偶尔返回 EAGAIN、EBUSY 等瞬时错误
  // （Node 内置重试不覆盖 EAGAIN），这里补一层有界重试；仍失败则放弃，不让清理拖垮用例。
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      return;
    } catch (err) {
      if (attempt === 4) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

export function initBareRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--bare', '--initial-branch=main', '.']);
  return dir;
}

export function cloneRepo(originDir, workDir) {
  fs.mkdirSync(path.dirname(workDir), { recursive: true });
  run('git', ['clone', originDir, workDir]).code === 0 || (() => { throw new Error('git clone failed'); })();
  git(workDir, ['checkout', '-B', 'main']);
  return workDir;
}

export function commitAndPush(workDir, fileRel, content, message, branch = 'main', remote = 'origin') {
  const full = path.join(workDir, fileRel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  git(workDir, ['add', fileRel]);
  git(workDir, ['commit', '--allow-empty', '-m', message]);
  git(workDir, ['push', remote, `HEAD:refs/heads/${branch}`]);
  return git(workDir, ['rev-parse', 'HEAD']);
}

export function revParse(dir, ref) {
  const r = run('git', ['-C', dir, 'rev-parse', '--verify', '--quiet', ref]);
  return r.code === 0 ? r.stdout.trim() : null;
}

export function listRefs(dir, prefix) {
  const out = git(dir, ['for-each-ref', '--format=%(refname)', prefix]);
  return out ? out.split(/\r?\n/).filter(Boolean).sort() : [];
}

export function createAnnotatedTag(workDir, tagName, message, remote = 'origin') {
  git(workDir, ['tag', '-a', tagName, '-m', message]);
  git(workDir, ['push', remote, `refs/tags/${tagName}:refs/tags/${tagName}`]);
  return git(workDir, ['rev-parse', `refs/tags/${tagName}`]);
}

export async function startMockServer(options = {}) {
  const state = {
    giteeLogin: 'alice',
    validToken: options.giteeToken || 'gitee-secret-token-123',
    repos: new Map(),
    issues: [],
    calls: [],
    failNextDefaultBranchPatch: false,
    failCreateRepo: false,
    // 依次对 GET /api/v5/user 返回的状态码队列（模拟 429/5xx 限流与瞬时故障，空则正常处理）。
    userStatuses: [],
    // 依次对 GET /api/v5/repos/:owner/:repo 返回的状态码队列。
    repoGetStatuses: [],
    nextIssueNumber: 1,
  };

  // Seed default Gitee repo for alice/<repoName> if specified by caller via state.repos.

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const pathname = u.pathname;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch { jsonBody = null; }

    state.calls.push({
      method: req.method,
      pathname,
      queryToken: u.searchParams.get('access_token'),
      authHeader: req.headers.authorization || '',
      body: jsonBody,
      rawBody,
    });

    const send = (status, obj) => {
      const payload = JSON.stringify(obj);
      res.writeHead(status, { 'Content-Type': 'application/json;charset=utf-8' });
      res.end(payload);
    };

    // Gitee APIs
    if (pathname === '/api/v5/user' && req.method === 'GET') {
      const forced = Number(state.userStatuses.shift() || 0);
      if (forced >= 400) return send(forced, { message: forced === 429 ? 'rate limit exceeded' : 'simulated api failure' });
      const tok = u.searchParams.get('access_token');
      if (tok !== state.validToken) return send(401, { message: 'Invalid token' });
      return send(200, { login: state.giteeLogin });
    }
    if (pathname === '/api/v5/user/repos' && req.method === 'POST') {
      const tok = u.searchParams.get('access_token');
      if (tok !== state.validToken) return send(401, { message: 'Invalid token' });
      if (state.failCreateRepo) return send(422, { message: 'create failed simulated' });
      const name = jsonBody && jsonBody.name;
      if (!name) return send(400, { message: 'name required' });
      const key = `${state.giteeLogin}/${name}`;
      const repo = { name, full_name: key, default_branch: 'master', private: false };
      state.repos.set(key, repo);
      return send(201, repo);
    }
    const repoMatch = pathname.match(/^\/api\/v5\/repos\/([^/]+)\/([^/]+)$/);
    if (repoMatch) {
      const key = `${decodeURIComponent(repoMatch[1])}/${decodeURIComponent(repoMatch[2])}`;
      if (req.method === 'GET') {
        const forced = Number(state.repoGetStatuses.shift() || 0);
        if (forced >= 400) return send(forced, { message: 'simulated repo api failure' });
        const repo = state.repos.get(key);
        return repo ? send(200, repo) : send(404, { message: 'Not Found Project' });
      }
      if (req.method === 'PATCH') {
        if (state.failNextDefaultBranchPatch) {
          state.failNextDefaultBranchPatch = false;
          return send(422, { message: 'cannot change default branch simulated' });
        }
        const repo = state.repos.get(key);
        if (!repo) return send(404, { message: 'Not Found Project' });
        // 与真实 Gitee 对齐：PATCH 仓库时 name 必填，缺失返回 400 name is missing。
        if (!jsonBody || !jsonBody.name) return send(400, { messages: ['name is missing'] });
        if (jsonBody.default_branch) repo.default_branch = jsonBody.default_branch;
        return send(200, repo);
      }
    }

    // GitHub Issues API
    const issuesListMatch = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/issues$/);
    if (issuesListMatch && req.method === 'GET') {
      const stateFilter = u.searchParams.get('state') || 'open';
      return send(200, state.issues.filter((i) => i.state === stateFilter));
    }
    if (issuesListMatch && req.method === 'POST') {
      const issue = {
        number: state.nextIssueNumber++,
        title: (jsonBody && jsonBody.title) || '',
        body: (jsonBody && jsonBody.body) || '',
        state: 'open',
      };
      state.issues.push(issue);
      return send(201, issue);
    }
    const issueItemMatch = pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/issues\/(\d+)$/);
    if (issueItemMatch && req.method === 'PATCH') {
      const num = Number(issueItemMatch[3]);
      const issue = state.issues.find((i) => i.number === num);
      if (!issue) return send(404, { message: 'Not Found' });
      if (jsonBody && typeof jsonBody.body === 'string') issue.body = jsonBody.body;
      if (jsonBody && typeof jsonBody.state === 'string') issue.state = jsonBody.state;
      return send(200, issue);
    }

    send(404, { message: `Unhandled mock route: ${req.method} ${pathname}` });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    state,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export function runSyncScript({ env = {}, tmpDir, timeout = 150000, scriptPath = SYNC_SCRIPT_PATH } = {}) {
  const bash = findGitBash();
  const workTmp = tmpDir || makeTempDir('gitsync-script-tmp-');
  fs.mkdirSync(workTmp, { recursive: true });
  // Get MSYS-friendly TMPDIR via cygpath from the same Git Bash.
  let tmpPosix = toPosixPath(workTmp);
  if (process.platform === 'win32') {
    const cp = run(bash, ['-c', 'cygpath -u "$1"', '_', workTmp]);
    if (cp.code === 0 && cp.stdout.trim()) tmpPosix = cp.stdout.trim();
  }
  const scriptPosix = toPosixPath(scriptPath);

  const cleanEnv = {
    ...process.env,
    LC_ALL: 'C',
    LANG: 'C',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    GITEE_TOKEN: '',
    GITHUB_TOKEN: '',
    SOURCE_TOKEN: '',
    GITEE_BASE_URL: '',
    GITHUB_API_URL: '',
    GITHUB_REPOSITORY: '',
    SOURCE_URL: '',
    TARGET_URL: '',
    GITEE_OWNER: '',
    GITEE_REPO: '',
    GITEE_AUTH_USER: '',
    CREATE_IF_MISSING: 'false',
    STATE_REF: 'refs/gitsync/state',
    ...env,
  };
  // Remove empty strings for optional vars so shell defaults apply cleanly.
  for (const k of Object.keys(cleanEnv)) {
    if (cleanEnv[k] === '' && [
      'GITEE_BASE_URL', 'GITHUB_API_URL', 'GITHUB_REPOSITORY', 'SOURCE_URL',
      'TARGET_URL', 'GITEE_OWNER', 'GITEE_REPO', 'GITEE_AUTH_USER', 'GITHUB_TOKEN', 'SOURCE_TOKEN',
    ].includes(k)) {
      delete cleanEnv[k];
    }
  }

  // Run asynchronously so this Node process's event loop stays free to serve Mock HTTP requests.
  const cmd = 'export TMPDIR="$1"; shift; bash "$1"';
  return new Promise((resolve) => {
    const child = spawn(bash, ['-c', cmd, '_', tmpPosix, scriptPosix], {
      env: cleanEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });

    const timer = setTimeout(() => {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      } else {
        child.kill('SIGKILL');
      }
    }, timeout);

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stderr += String(err.message || err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const leftovers = fs.existsSync(workTmp) ? fs.readdirSync(workTmp) : [];
      if (!tmpDir) removeDir(workTmp);
      resolve({ code: code === null ? 1 : code, stdout, stderr, leftovers, workTmp });
    });
  });
}

// 在测试根目录安装一组“客户端” git 钩子并通过 GIT_CONFIG_GLOBAL 注入给同步脚本。
// 钩子只影响同步脚本自身发起的 git 调用（测试里用 git()/run() 的初始化推送不受影响）。
export function installGlobalHooks(root, hooks = {}) {
  const hooksDir = path.join(root, 'sync-git-hooks');
  fs.mkdirSync(hooksDir, { recursive: true });
  for (const [name, body] of Object.entries(hooks)) {
    const hookPath = path.join(hooksDir, name);
    fs.writeFileSync(hookPath, body.startsWith('#!') ? body : `#!/bin/sh\n${body}`, 'utf8');
    fs.chmodSync(hookPath, 0o755);
  }
  const configPath = path.join(root, 'sync-git-hooks-config');
  fs.writeFileSync(configPath, `[core]\n\thooksPath = ${toPosixPath(hooksDir)}\n`, 'utf8');
  return { configPath, hooksDir };
}

// pre-push 钩子体：每次 `git push` 调用记录一行远端名（$1 为 remote 名）。
export function pushCounterHookBody(logPath) {
  return `printf '%s\\n' "\${1-unknown}" >> "${toPosixPath(logPath)}"\nexit 0\n`;
}

export function readPushCalls(logPath) {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8').split(/\r?\n/).filter(Boolean);
}

// 在 bare 仓库装 pre-receive 钩子，按“每次 push 一组”记录服务端收到的引用名，
// 用于断言“同一 remote 的多引用合并为一次批量推送”。
export function installReceiveLog(bareDir, logPath) {
  const hookDir = path.join(bareDir, 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookPath = path.join(hookDir, 'pre-receive');
  fs.writeFileSync(
    hookPath,
    `#!/bin/sh\n{\n  printf '#push\\n'\n  while read -r old new ref; do printf '%s\\n' "$ref"; done\n} >> "${toPosixPath(logPath)}"\nexit 0\n`,
    'utf8',
  );
  fs.chmodSync(hookPath, 0o755);
  // 同步脚本用 GIT_CONFIG_GLOBAL 注入客户端 hooksPath，本地推送时该环境会被 receive-pack 继承；
  // 这里把服务端仓库的 hooksPath 固定为自己的 hooks 目录（仓库级配置优先于全局），避免钩子被遮蔽。
  git(bareDir, ['config', 'core.hooksPath', toPosixPath(hookDir)]);
  return {
    // 返回 [[ref, ref, ...], ...]：每个内部数组对应一次 push。
    batches() {
      if (!fs.existsSync(logPath)) return [];
      const batches = [];
      let current = null;
      for (const line of fs.readFileSync(logPath, 'utf8').split(/\r?\n/)) {
        if (!line) continue;
        if (line === '#push') {
          current = [];
          batches.push(current);
          continue;
        }
        if (current) current.push(line);
      }
      return batches;
    },
    reset() {
      fs.rmSync(logPath, { force: true });
    },
  };
}

// 写一个 pre-receive 钩子，用固定脚本内容决定是否拒绝整批推送（模拟保护分支/权限拦截）。
export function installPreReceiveScript(bareDir, script) {
  const hookDir = path.join(bareDir, 'hooks');
  fs.mkdirSync(hookDir, { recursive: true });
  const hookPath = path.join(hookDir, 'pre-receive');
  fs.writeFileSync(hookPath, script, 'utf8');
  fs.chmodSync(hookPath, 0o755);
  git(bareDir, ['config', 'core.hooksPath', toPosixPath(hookDir)]);
  return hookPath;
}

