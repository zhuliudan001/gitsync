import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CLI_PATH, PROJECT_ROOT, SYNC_SCRIPT_PATH, makeTempDir, removeDir, run } from './helpers.mjs';

function makeGitDir(t) {
  const dir = makeTempDir('gitsync-cli-test-');
  t.after(() => removeDir(dir));
  const r = run('git', ['init', dir]);
  assert.equal(r.code, 0, r.stderr);
  run('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:octo/demo.git']);
  return dir;
}

// Install a fake `gh` earlier in PATH so tests never touch real GitHub or real gh credentials.
// mode: 'fail' -> every gh call exits 1 (gh unusable).
// mode: 'ok'   -> every gh call logs args and stdin to logFile and exits 0.
function makeGhStub(t, mode) {
  const dir = makeTempDir(`gitsync-gh-stub-${mode}-`);
  t.after(() => removeDir(dir));
  const logFile = path.join(dir, 'gh-calls.jsonl');
  const stubJs = path.join(dir, 'stub.cjs');
  fs.writeFileSync(stubJs, `
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
if (process.env.STUB_MODE === 'ok' && process.env.STUB_LOG_FILE) {
  fs.appendFileSync(process.env.STUB_LOG_FILE, JSON.stringify({ args: process.argv.slice(2), stdin: input }) + '\\n');
}
process.exit(process.env.STUB_MODE === 'ok' ? 0 : 1);
`, 'utf8');

  const env = { ...process.env, PATH: `${dir}${path.delimiter}${process.env.PATH}`, STUB_MODE: mode, STUB_LOG_FILE: logFile };
  if (process.platform === 'win32') {
    const nodeExe = process.execPath;
    const cmdContent = `@echo off\r\n"${nodeExe}" "${stubJs}" %*\r\nexit /b %ERRORLEVEL%\r\n`;
    fs.writeFileSync(path.join(dir, 'gh.cmd'), cmdContent, 'utf8');
  } else {
    const shPath = path.join(dir, 'gh');
    fs.writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${stubJs}" "$@"\n`, 'utf8');
    fs.chmodSync(shPath, 0o755);
  }
  const readCalls = () => {
    if (!fs.existsSync(logFile)) return [];
    return fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  };
  return { env, readCalls };
}

function extractInlineScript(yaml) {
  const lines = yaml.replace(/\r\n/g, '\n').split('\n');
  const idx = lines.findIndex((l) => /^\s*run:\s*\|\s*$/.test(l));
  assert.ok(idx >= 0, 'workflow must contain a run: | block');
  const out = [];
  for (let i = idx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') {
      out.push('');
      continue;
    }
    assert.ok(line.startsWith('          '), `line ${i + 1} must be indented by 10 spaces: ${JSON.stringify(line)}`);
    out.push(line.slice(10));
  }
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

test('--help 正常退出并输出使用说明', () => {
  const r = run(process.execPath, [CLI_PATH, '--help']);
  assert.equal(r.code, 0);
  assert.ok(r.stdout.includes('init'));
  assert.ok(r.stdout.includes('GITEE_TOKEN'));
});

test('仓库自带 gitsync.yml 的内联脚本与 scripts/sync.sh 保持一致（防漂移）', () => {
  const wfPath = path.join(PROJECT_ROOT, '.github', 'workflows', 'gitsync.yml');
  const yaml = fs.readFileSync(wfPath, 'utf8');
  const scriptOriginal = fs.readFileSync(SYNC_SCRIPT_PATH, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  assert.equal(
    extractInlineScript(yaml),
    scriptOriginal,
    '修改 scripts/sync.sh 后请重新生成 .github/workflows/gitsync.yml（node bin/gitsync.mjs init --dir . --force ...）',
  );
});

test('非 Git 目录拒绝执行且退出码非零，不创建任何文件', (t) => {
  const dir = makeTempDir('gitsync-not-git-');
  t.after(() => removeDir(dir));
  const r = run(process.execPath, [CLI_PATH, 'init', '--dir', dir]);
  assert.equal(r.code, 1);
  assert.ok((r.stderr + r.stdout).includes('不是 Git'));
  assert.equal(fs.existsSync(path.join(dir, '.github')), false);
});

test('init 生成自包含双向 workflow 并输出手动 Secret 指引，含防覆盖与 --force 保护', (t) => {
  const dir = makeGitDir(t);
  const stub = makeGhStub(t, 'fail');
  const r = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--gitee-owner', 'mygitee', '--create-if-missing',
  ], { env: stub.env });

  assert.equal(r.code, 0, r.stderr);
  const wfPath = path.join(dir, '.github', 'workflows', 'gitsync.yml');
  assert.ok(fs.existsSync(wfPath));

  const yaml = fs.readFileSync(wfPath, 'utf8');
  const scriptOriginal = fs.readFileSync(SYNC_SCRIPT_PATH, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  assert.equal(extractInlineScript(yaml), scriptOriginal, 'inline script must match scripts/sync.sh exactly');

  assert.ok(!yaml.includes('schedule:'), 'default workflow must not configure a schedule (enable it manually when wanted)');
  assert.ok(!yaml.includes('cron:'), 'default workflow must not configure cron');
  assert.ok(yaml.includes('workflow_dispatch:'), 'must include manual trigger');
  assert.ok(/branches:\s*\n\s*- '\*\*'/.test(yaml), 'must trigger on all branches');
  assert.ok(/tags:\s*\n\s*- '\*\*'/.test(yaml), 'must trigger on all tags');
  assert.ok(yaml.includes('contents: write') && yaml.includes('issues: write'));
  assert.ok(yaml.includes('cancel-in-progress: false'));
  assert.ok(yaml.includes('GITEE_TOKEN: ${{ secrets.GITEE_TOKEN }}'));
  assert.ok(yaml.includes("GITEE_OWNER: 'mygitee'"));
  assert.ok(yaml.includes("CREATE_IF_MISSING: 'true'"));
  assert.ok(!yaml.includes('uses:'), 'generated workflow must not depend on external Actions');

  // Manual secret guide because gh stub fails.
  assert.ok(r.stdout.includes('https://gitee.com/profile/personal_access_tokens'));
  assert.ok(r.stdout.includes('https://github.com/octo/demo/settings/secrets/actions/new'));
  assert.ok(r.stdout.includes('projects'));

  // Anti-overwrite protection without --force.
  const before = fs.readFileSync(wfPath, 'utf8');
  const rNoForce = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--gitee-owner', 'should-not-apply',
  ], { env: stub.env });
  assert.equal(rNoForce.code, 1, 'non-interactive overwrite without --force must fail');
  assert.ok((rNoForce.stderr + rNoForce.stdout).includes('--force'));
  assert.equal(fs.readFileSync(wfPath, 'utf8'), before, 'existing workflow must remain unchanged');

  // With --force it updates.
  const rForce = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--gitee-owner', 'changed-owner', '--force',
  ], { env: stub.env });
  assert.equal(rForce.code, 0, rForce.stderr);
  assert.ok(fs.readFileSync(wfPath, 'utf8').includes("GITEE_OWNER: 'changed-owner'"));
});

test('传 --token 且 gh 可用时通过 stdin 安全写入 GITEE_TOKEN Secret，令牌不入命令行参数也不打印', (t) => {
  const dir = makeGitDir(t);
  const stub = makeGhStub(t, 'ok');
  const secret = 'super-private-gitee-token-abc999';
  const r = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--token', secret,
  ], { env: stub.env });

  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), 'token must not be echoed in CLI output');

  const calls = stub.readCalls();
  const secretCall = calls.find((c) => c.args[0] === 'secret' && c.args[1] === 'set');
  assert.ok(secretCall, `expected gh secret set to be called, got: ${JSON.stringify(calls)}`);
  assert.deepEqual(secretCall.args, ['secret', 'set', 'GITEE_TOKEN', '--repo', 'octo/demo']);
  assert.equal(secretCall.stdin, secret, 'token must be passed via stdin only');
  assert.ok(!secretCall.args.includes(secret), 'token must never appear in argv');
  assert.ok(r.stdout.includes('已'), 'should confirm secret was configured');
});

test('传 --token 但 gh 不可用时绝不泄露令牌到输出，回退打印手动指引', (t) => {
  const dir = makeGitDir(t);
  const stub = makeGhStub(t, 'fail');
  const secret = 'super-private-gitee-token-abc999';
  const r = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--token', secret,
  ], { env: stub.env });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), 'token must not be echoed in CLI output');
  assert.ok(r.stdout.includes('GITEE_TOKEN'));
  assert.ok(r.stdout.includes('https://gitee.com/profile/personal_access_tokens'));
  assert.deepEqual(stub.readCalls(), [], 'failing gh must never receive secret set');
});
