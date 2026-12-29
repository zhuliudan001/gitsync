import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { CLI_PATH, SYNC_SCRIPT_PATH, makeTempDir, removeDir, run } from './helpers.mjs';

function makeGitDir(t) {
  const dir = makeTempDir('gitsync-cli-test-');
  t.after(() => removeDir(dir));
  const r = run('git', ['init', dir]);
  assert.equal(r.code, 0, r.stderr);
  run('git', ['-C', dir, 'remote', 'add', 'origin', 'git@github.com:octo/demo.git']);
  return dir;
}

// Create a PATH containing only git so tests never invoke real gh or touch the network.
function gitOnlyPath(dir) {
  const binDir = path.join(dir, 'isolated-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const gitPath = run('where', process.platform === 'win32' ? ['git.exe'] : ['git']).stdout
    ? run('where', process.platform === 'win32' ? ['git.exe'] : ['git']).stdout.split(/\r?\n/)[0].trim()
    : 'git';
  const linkPath = path.join(binDir, process.platform === 'win32' ? 'git.exe' : 'git');
  fs.symlinkSync(gitPath, linkPath);
  return binDir;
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

test('非 Git 目录拒绝执行且退出码非零，不创建任何文件', (t) => {
  const dir = makeTempDir('gitsync-not-git-');
  t.after(() => removeDir(dir));
  const r = run(process.execPath, [CLI_PATH, 'init', '--dir', dir]);
  assert.equal(r.code, 1);
  assert.ok((r.stderr + r.stdout).includes('不是 Git'));
  assert.equal(fs.existsSync(path.join(dir, '.github')), false);
});

test('init 生成自包含双向 workflow（内联脚本一致、触发器/权限/并发正确）并输出 Secret 指引', (t) => {
  const dir = makeGitDir(t);
  const binDir = gitOnlyPath(dir);
  const r = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--gitee-owner', 'mygitee', '--create-if-missing',
  ], { env: { PATH: binDir } });

  assert.equal(r.code, 0, r.stderr);
  const wfPath = path.join(dir, '.github', 'workflows', 'gitsync.yml');
  assert.ok(fs.existsSync(wfPath));

  const yaml = fs.readFileSync(wfPath, 'utf8');
  const scriptOriginal = fs.readFileSync(SYNC_SCRIPT_PATH, 'utf8').replace(/\r\n/g, '\n').replace(/\n+$/, '');
  assert.equal(extractInlineScript(yaml), scriptOriginal, 'inline script must match scripts/sync.sh exactly');

  assert.ok(yaml.includes("cron: '*/5 * * * *'"), 'must include 5-minute schedule');
  assert.ok(yaml.includes('workflow_dispatch:'), 'must include manual trigger');
  assert.ok(/branches:\s*\n\s*- '\*\*'/.test(yaml), 'must trigger on all branches');
  assert.ok(/tags:\s*\n\s*- '\*\*'/.test(yaml), 'must trigger on all tags');
  assert.ok(yaml.includes('contents: write') && yaml.includes('issues: write'));
  assert.ok(yaml.includes('cancel-in-progress: false'));
  assert.ok(yaml.includes('GITEE_TOKEN: ${{ secrets.GITEE_TOKEN }}'));
  assert.ok(yaml.includes("GITEE_OWNER: 'mygitee'"));
  assert.ok(yaml.includes("CREATE_IF_MISSING: 'true'"));
  assert.ok(!yaml.includes('uses:'), 'generated workflow must not depend on external Actions');

  // Manual secret guide because gh is not in isolated PATH.
  assert.ok(r.stdout.includes('https://gitee.com/profile/personal_access_tokens'));
  assert.ok(r.stdout.includes('https://github.com/octo/demo/settings/secrets/actions/new'));
  assert.ok(r.stdout.includes('projects'));

  // Anti-overwrite protection without --force.
  const before = fs.readFileSync(wfPath, 'utf8');
  const rNoForce = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--gitee-owner', 'should-not-apply',
  ], { env: { PATH: binDir } });
  assert.equal(rNoForce.code, 1, 'non-interactive overwrite without --force must fail');
  assert.ok((rNoForce.stderr + rNoForce.stdout).includes('--force'));
  assert.equal(fs.readFileSync(wfPath, 'utf8'), before, 'existing workflow must remain unchanged');

  // With --force it updates.
  const rForce = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--gitee-owner', 'changed-owner', '--force',
  ], { env: { PATH: binDir } });
  assert.equal(rForce.code, 0, rForce.stderr);
  assert.ok(fs.readFileSync(wfPath, 'utf8').includes("GITEE_OWNER: 'changed-owner'"));
});

test('传 --token 且 gh 不可用时绝不泄露令牌到输出，回退打印手动指引', (t) => {
  const dir = makeGitDir(t);
  const binDir = gitOnlyPath(dir);
  const secret = 'super-private-gitee-token-abc999';
  const r = run(process.execPath, [
    CLI_PATH, 'init', '--dir', dir, '--token', secret,
  ], { env: { PATH: binDir } });
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), 'token must not be echoed in CLI output');
  assert.ok(r.stdout.includes('GITEE_TOKEN'));
  assert.ok(r.stdout.includes('https://gitee.com/profile/personal_access_tokens'));
});
