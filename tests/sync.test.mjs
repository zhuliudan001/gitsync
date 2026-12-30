import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  startMockServer,
  makeTempDir,
  removeDir,
  initBareRepo,
  cloneRepo,
  commitAndPush,
  revParse,
  git,
  run,
  createAnnotatedTag,
  runSyncScript,
} from './helpers.mjs';

const TEST_TOKEN = 'gitee-secret-token-123';
const TEST_GH_TOKEN = 'gh-secret-token-456';
const ISSUE_TITLE = '[GitSync] 同步冲突待处理';

async function setup(t, opts = {}) {
  const root = makeTempDir('gitsync-fixture-');
  const ghBare = initBareRepo(path.join(root, 'github.git'));
  const giteeBare = initBareRepo(path.join(root, 'gitee.git'));
  const ghWork = cloneRepo(ghBare, path.join(root, 'gh-work'));
  const giteeWork = cloneRepo(giteeBare, path.join(root, 'gitee-work'));

  const server = await startMockServer({ giteeToken: TEST_TOKEN });
  const owner = opts.giteeOwner || server.state.giteeLogin;
  const repoName = opts.giteeRepo || 'demo';
  const repoKey = `${owner}/${repoName}`;
  server.state.repos.set(repoKey, { name: repoName, full_name: repoKey, default_branch: 'master', private: false });

  t.after(async () => {
    await server.close();
    removeDir(root);
  });

  const baseEnv = {
    GITEE_TOKEN: TEST_TOKEN,
    GITHUB_TOKEN: opts.githubToken !== undefined ? opts.githubToken : TEST_GH_TOKEN,
    SOURCE_URL: ghBare,
    TARGET_URL: giteeBare,
    GITEE_BASE_URL: server.url,
    GITHUB_API_URL: server.url,
    GITHUB_REPOSITORY: 'octo/demo',
    GITEE_OWNER: owner,
    GITEE_REPO: repoName,
    GITEE_AUTH_USER: server.state.giteeLogin,
    CREATE_IF_MISSING: 'false',
  };

  const runSync = (overrides = {}, runOpts = {}) =>
    runSyncScript({ env: { ...baseEnv, ...overrides }, ...runOpts });

  return { root, ghBare, giteeBare, ghWork, giteeWork, server, baseEnv, runSync };
}

function seedSharedMain(ctx) {
  const base = commitAndPush(ctx.ghWork, 'base.txt', 'base\n', 'base', 'main');
  git(ctx.giteeWork, ['fetch', ctx.ghBare, 'main']);
  git(ctx.giteeWork, ['reset', '--hard', base]);
  git(ctx.giteeWork, ['push', 'origin', `${base}:refs/heads/main`]);
  return base;
}

function readRefsState(dir) {
  const out = git(dir, ['for-each-ref', '--format=%(refname) %(objectname)', 'refs/heads', 'refs/tags']);
  return out ? out.split(/\r?\n/).sort() : [];
}

function assertNoTokenLeak(res, extraSecrets = [TEST_TOKEN, TEST_GH_TOKEN]) {
  for (const s of extraSecrets.filter(Boolean)) {
    assert.ok(!res.stdout.includes(s), `stdout must not contain secret: ${s}\n${res.stdout}`);
    assert.ok(!res.stderr.includes(s), `stderr must not contain secret: ${s}\n${res.stderr}`);
  }
}

describe('scripts/sync.sh 离线端到端测试', { concurrency: 4 }, () => {
  test('首次双向补齐、annotated 标签原样保留、排除非分支标签引用、快照与默认分支对齐', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, runSync } = ctx;

    const mainGh = commitAndPush(ghWork, 'readme.md', 'hello from github', 'init main', 'main');
    const ghOnly = commitAndPush(ghWork, 'gh.txt', 'gh-only branch', 'gh-only', 'gh-only');
    git(ghWork, ['checkout', 'main']);
    const annotatedOid = createAnnotatedTag(ghWork, 'v-gh', 'annotated release');
    git(ghWork, ['tag', 'v-light']);
    git(ghWork, ['push', 'origin', 'refs/tags/v-light']);
    git(ghBare, ['update-ref', 'refs/pull/1/head', mainGh]);

    const gOnly = commitAndPush(giteeWork, 'g.txt', 'g-only branch', 'gitee-only', 'gitee-only');
    git(giteeWork, ['tag', 'v-gitee']);
    git(giteeWork, ['push', 'origin', 'refs/tags/v-gitee']);
    git(giteeBare, ['update-ref', 'refs/pull/2/head', gOnly]);

    const res = await runSync();
    assert.equal(res.code, 0, `sync failed:\n${res.stdout}\n${res.stderr}`);
    assert.deepEqual(res.leftovers, [], 'temporary files must be cleaned up via trap');
    assertNoTokenLeak(res);

    assert.equal(revParse(giteeBare, 'refs/heads/main'), mainGh);
    assert.equal(revParse(giteeBare, 'refs/heads/gh-only'), ghOnly);
    assert.equal(revParse(ghBare, 'refs/heads/gitee-only'), gOnly);

    assert.equal(revParse(giteeBare, 'refs/tags/v-gh'), annotatedOid);
    assert.equal(git(giteeBare, ['cat-file', '-t', annotatedOid]), 'tag', 'annotated tag object must stay a tag object');
    assert.equal(revParse(ghBare, 'refs/tags/v-gitee'), revParse(giteeBare, 'refs/tags/v-gitee'));

    assert.equal(revParse(giteeBare, 'refs/pull/1/head'), null, 'refs/pull from GitHub must not reach Gitee');
    assert.equal(revParse(ghBare, 'refs/pull/2/head'), null, 'refs/pull from Gitee must not reach GitHub');

    assert.ok(revParse(ghBare, 'refs/gitsync/state'), 'state snapshot must be stored on GitHub custom ref');
    assert.equal(revParse(giteeBare, 'refs/gitsync/state'), null, 'state snapshot must not be pushed to Gitee');

    assert.equal(ctx.server.state.repos.get('alice/demo').default_branch, 'main', 'Gitee default branch aligned to main');
    const patchCall = ctx.server.state.calls.find((c) => c.method === 'PATCH' && c.pathname === '/api/v5/repos/alice/demo');
    assert.ok(patchCall, 'expected a PATCH call to align the default branch');
    assert.equal(patchCall.body && patchCall.body.name, 'demo', 'PATCH body must carry the repo name: Gitee rejects it with 400 "name is missing" otherwise');
  });

  test('双向快进与空闲幂等（第二次运行不产生任何 push 或新快照提交）', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, runSync } = ctx;
    seedSharedMain(ctx);

    const r1 = await runSync();
    assert.equal(r1.code, 0, r1.stderr);

    const m1 = commitAndPush(ghWork, 'gh2.txt', 'gh new', 'gh advance', 'main');
    git(giteeWork, ['checkout', '-B', 'feature-from-gitee', 'main']);
    const g1 = commitAndPush(giteeWork, 'g2.txt', 'g new', 'g advance', 'feature-from-gitee');

    const r2 = await runSync();
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(revParse(giteeBare, 'refs/heads/main'), m1, 'GH main fast-forwarded to Gitee');
    assert.equal(revParse(ghBare, 'refs/heads/feature-from-gitee'), g1, 'Gitee branch fast-forwarded to GitHub');

    const ghRefsBefore = readRefsState(ghBare);
    const gRefsBefore = readRefsState(giteeBare);
    const stateCommitBefore = revParse(ghBare, 'refs/gitsync/state');

    const r3 = await runSync();
    assert.equal(r3.code, 0, r3.stderr);
    assert.deepEqual(readRefsState(ghBare), ghRefsBefore, 'GitHub refs unchanged on idle run');
    assert.deepEqual(readRefsState(giteeBare), gRefsBefore, 'Gitee refs unchanged on idle run');
    assert.equal(revParse(ghBare, 'refs/gitsync/state'), stateCommitBefore, 'idle run must not create new snapshot commit');
  });

  test('分叉无冲突自动合并生成双父提交并收敛两端，再次运行不循环', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, server, runSync } = ctx;
    const base = seedSharedMain(ctx);

    commitAndPush(ghWork, 'from-gh.txt', 'gh side', 'gh commit', 'main');
    git(giteeWork, ['checkout', '-B', 'main', base]);
    commitAndPush(giteeWork, 'from-gitee.txt', 'gitee side', 'gitee commit', 'main');

    const r1 = await runSync();
    assert.equal(r1.code, 0, `merge failed:\n${r1.stdout}\n${r1.stderr}`);

    const shaGh = revParse(ghBare, 'refs/heads/main');
    const shaG = revParse(giteeBare, 'refs/heads/main');
    assert.ok(shaGh && shaGh === shaG, 'both remotes must converge to identical merge commit SHA');

    const parents = git(ghBare, ['rev-list', '--parents', '-n', '1', shaGh]).split(/\s+/);
    assert.equal(parents.length, 3, 'merge commit must have exactly two parents');
    assert.equal(git(ghBare, ['show', `${shaGh}:from-gh.txt`]), 'gh side');
    assert.equal(git(ghBare, ['show', `${shaGh}:from-gitee.txt`]), 'gitee side');
    assert.equal(server.state.issues.length, 0);

    const r2 = await runSync();
    assert.equal(r2.code, 0, r2.stderr);
    assert.equal(revParse(ghBare, 'refs/heads/main'), shaGh, 'second run must not create another merge commit');
    assert.equal(revParse(giteeBare, 'refs/heads/main'), shaGh);
  });

  test('分叉冲突不覆盖任何一端，Issue 创建/去重更新/忽略 PR，部分分支仍同步，解决后自动关闭', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, server, root, runSync } = ctx;
    const base = commitAndPush(ghWork, 'file.txt', 'base\n', 'base', 'main');
    git(giteeWork, ['fetch', ghBare, 'main']);
    git(giteeWork, ['reset', '--hard', base]);

    const ghSha = commitAndPush(ghWork, 'file.txt', 'gh version\n', 'gh edit', 'main');
    git(giteeWork, ['checkout', '-B', 'main', base]);
    const gSha = commitAndPush(giteeWork, 'file.txt', 'gitee version\n', 'gitee edit', 'main');

    commitAndPush(ghWork, 'ok.txt', 'ok', 'ok branch', 'sync-ok');

    server.state.issues.push({ number: 999, title: ISSUE_TITLE, body: 'PR not issue', state: 'open', pull_request: { url: 'x' } });
    server.state.nextIssueNumber = 1000;

    const r1 = await runSync();
    assert.equal(r1.code, 1, 'conflict must exit with code 1');
    assertNoTokenLeak(r1);
    assert.equal(revParse(ghBare, 'refs/heads/main'), ghSha, 'GitHub main untouched on conflict');
    assert.equal(revParse(giteeBare, 'refs/heads/main'), gSha, 'Gitee main untouched on conflict');
    assert.equal(revParse(giteeBare, 'refs/heads/sync-ok'), revParse(ghBare, 'refs/heads/sync-ok'), 'non-conflicting branch still synced');

    const openConflictIssues = () =>
      server.state.issues.filter((i) => i.title === ISSUE_TITLE && i.state === 'open' && !i.pull_request);
    assert.equal(openConflictIssues().length, 1, 'exactly one conflict issue created');
    const issueNum = openConflictIssues()[0].number;
    assert.ok(openConflictIssues()[0].body.includes('main'));

    const r2 = await runSync();
    assert.equal(r2.code, 1);
    assert.equal(openConflictIssues().length, 1, 'no duplicate issue created on repeated conflict');
    assert.equal(openConflictIssues()[0].number, issueNum);
    assert.ok(
      server.state.calls.some((c) => c.method === 'PATCH' && c.pathname === `/repos/octo/demo/issues/${issueNum}`),
      'existing issue should be PATCH-updated, not skipped',
    );
    assert.equal(server.state.issues.find((i) => i.number === 999).state, 'open', 'PR with same title is never closed');

    const mergeWork = cloneRepo(ghBare, path.join(root, 'human-merge'));
    git(mergeWork, ['remote', 'add', 'gitee-remote', giteeBare]);
    git(mergeWork, ['fetch', 'gitee-remote', 'main']);
    const mergeRun = run('git', [
      '-c', 'user.name=Test User', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false',
      '-C', mergeWork, 'merge', 'gitee-remote/main', '-m', 'manual resolve merge',
    ]);
    assert.notEqual(mergeRun.code, 0, 'expected merge conflict in human reproduction');
    assert.match(mergeRun.stdout + mergeRun.stderr, /CONFLICT/i, 'merge must fail due to a real conflict, not env errors');
    assert.ok(fs.existsSync(path.join(mergeWork, '.git', 'MERGE_HEAD')), 'MERGE_HEAD must exist before resolving');
    fs.writeFileSync(path.join(mergeWork, 'file.txt'), 'resolved combined\n', 'utf8');
    git(mergeWork, ['add', 'file.txt']);
    git(mergeWork, ['commit', '-m', 'manual resolve merge']);
    const parents = git(mergeWork, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(/\s+/);
    assert.equal(parents.length, 3, 'human resolution commit must have two parents');
    git(mergeWork, ['push', 'origin', 'main']);

    const r3 = await runSync();
    assert.equal(r3.code, 0, `post-resolution sync failed:\n${r3.stdout}\n${r3.stderr}`);
    assert.equal(revParse(giteeBare, 'refs/heads/main'), revParse(ghBare, 'refs/heads/main'), 'both converge after human resolution');
    assert.equal(server.state.issues.find((i) => i.number === issueNum).state, 'closed', 'conflict issue auto-closed');
    assert.equal(server.state.issues.find((i) => i.number === 999).state, 'open');
  });

  test('同名标签指向不同提交时不强推覆盖并纳入冲突告警', async (t) => {
    const { ghBare, giteeBare, ghWork, giteeWork, server, runSync } = await setup(t);
    const shaGh = commitAndPush(ghWork, 'a.txt', 'gh', 'gh tag target', 'main');
    git(ghWork, ['tag', 'v-dup']);
    git(ghWork, ['push', 'origin', 'refs/tags/v-dup']);

    const shaG = commitAndPush(giteeWork, 'b.txt', 'g', 'gitee tag target', 'other');
    git(giteeWork, ['tag', 'v-dup', shaG]);
    git(giteeWork, ['push', 'origin', 'refs/tags/v-dup']);
    assert.notEqual(shaGh, shaG);

    const res = await runSync();
    assert.equal(res.code, 1);
    assert.equal(revParse(ghBare, 'refs/tags/v-dup'), shaGh, 'GH tag untouched');
    assert.equal(revParse(giteeBare, 'refs/tags/v-dup'), shaG, 'Gitee tag untouched');
    const issue = server.state.issues.find((i) => i.title === ISSUE_TITLE && i.state === 'open');
    assert.ok(issue && issue.body.includes('v-dup'));
  });

  test('删除不传播且不复活、双端删除后清除快照、随后重建同名引用可再次同步（分支与标签）', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, runSync } = ctx;
    const base = seedSharedMain(ctx);

    git(ghWork, ['checkout', '-b', 'keep']);
    commitAndPush(ghWork, 'keep.txt', 'keep', 'keep branch', 'keep');
    git(ghWork, ['tag', 't1', base]);
    git(ghWork, ['push', 'origin', 'refs/tags/t1']);

    const r0 = await runSync();
    assert.equal(r0.code, 0, r0.stderr);
    assert.ok(revParse(giteeBare, 'refs/heads/keep') && revParse(ghBare, 'refs/heads/keep'));
    assert.ok(revParse(giteeBare, 'refs/tags/t1') && revParse(ghBare, 'refs/tags/t1'));

    git(giteeBare, ['update-ref', '-d', 'refs/heads/keep']);
    git(giteeBare, ['update-ref', '-d', 'refs/tags/t1']);

    for (let round = 1; round <= 2; round++) {
      const r = await runSync();
      assert.equal(r.code, 0, `round ${round}: ${r.stderr}`);
      assert.ok(revParse(ghBare, 'refs/heads/keep'), `round ${round}: GitHub branch must not be deleted`);
      assert.ok(revParse(ghBare, 'refs/tags/t1'), `round ${round}: GitHub tag must not be deleted`);
      assert.equal(revParse(giteeBare, 'refs/heads/keep'), null, `round ${round}: deleted branch must NOT be resurrected on Gitee`);
      assert.equal(revParse(giteeBare, 'refs/tags/t1'), null, `round ${round}: deleted tag must NOT be resurrected on Gitee`);
    }

    const snap = git(ghBare, ['show', 'refs/gitsync/state:state']);
    assert.ok(snap.includes('branch keep 1 0'), `snapshot should record (1,0), got:\n${snap}`);

    git(ghBare, ['update-ref', '-d', 'refs/heads/keep']);
    git(ghBare, ['update-ref', '-d', 'refs/tags/t1']);
    const rBothDeleted = await runSync();
    assert.equal(rBothDeleted.code, 0, rBothDeleted.stderr);
    assert.equal(revParse(giteeBare, 'refs/heads/keep'), null);
    const snapAfterBoth = git(ghBare, ['show', 'refs/gitsync/state:state']);
    assert.ok(!snapAfterBoth.includes('branch keep '), 'deleted-from-both branch removed from snapshot');
    assert.ok(!snapAfterBoth.includes('tag t1 '), 'deleted-from-both tag removed from snapshot');

    git(giteeWork, ['fetch', 'origin', 'main']);
    git(giteeWork, ['reset', '--hard', 'origin/main']);
    const newKeep = commitAndPush(giteeWork, 'keep2.txt', 'again', 'recreate keep', 'main');
    git(giteeWork, ['push', 'origin', 'HEAD:refs/heads/keep']);
    git(ghWork, ['tag', '-f', 't1', 'HEAD']);
    git(ghWork, ['push', 'origin', 'refs/tags/t1']);

    const rRecreate = await runSync();
    assert.equal(rRecreate.code, 0, rRecreate.stderr);
    assert.equal(revParse(ghBare, 'refs/heads/keep'), newKeep, 'recreated branch synced from Gitee to GitHub');
    assert.equal(revParse(giteeBare, 'refs/tags/t1'), revParse(ghBare, 'refs/tags/t1'), 'recreated tag synced from GitHub to Gitee');
  });

  test('GITEE_OWNER/GITEE_AUTH_USER 解析规则：缺省查 /user、组织 owner 与个人认证 login 分离', async (t) => {
    const ctxA = await setup(t);
    commitAndPush(ctxA.ghWork, 'a.txt', 'a', 'init a', 'main');
    const rA = await ctxA.runSync({ GITEE_OWNER: '', GITEE_AUTH_USER: '' });
    assert.equal(rA.code, 0, rA.stderr);
    assert.ok(ctxA.server.state.calls.some((c) => c.method === 'GET' && c.pathname === '/api/v5/user' && c.queryToken === TEST_TOKEN), 'should query /api/v5/user with token');
    assert.ok(ctxA.server.state.calls.some((c) => c.method === 'PATCH' && c.pathname === '/api/v5/repos/alice/demo'), 'default repo namespace uses login alice');
    assertNoTokenLeak(rA);

    const ctxB = await setup(t);
    ctxB.server.state.repos.set('my-org/demo', { name: 'demo', full_name: 'my-org/demo', default_branch: 'master' });
    commitAndPush(ctxB.ghWork, 'a.txt', 'a', 'a', 'main');
    const rB = await ctxB.runSync({ GITEE_OWNER: 'my-org', GITEE_AUTH_USER: '' });
    assert.equal(rB.code, 0, rB.stderr);
    assert.ok(ctxB.server.state.calls.some((c) => c.method === 'PATCH' && c.pathname === '/api/v5/repos/my-org/demo'), 'target namespace is my-org while auth is separate');
  });

  test('CREATE_IF_MISSING：本人缺失仓库自动创建；非本人/组织缺失仓库拒绝自动建仓并非零退出', async (t) => {
    const ctx1 = await setup(t);
    ctx1.server.state.repos.clear();
    const r1 = await ctx1.runSync({ CREATE_IF_MISSING: 'true', GITEE_REPO: 'brand-new', GITEE_OWNER: '' });
    assert.equal(r1.code, 0, r1.stderr);
    assert.ok(ctx1.server.state.repos.has('alice/brand-new'), 'alice/brand-new auto-created via API');
    assert.ok(ctx1.server.state.calls.some((c) => c.method === 'POST' && c.pathname === '/api/v5/user/repos'));

    const ctx2 = await setup(t);
    const mainBefore = revParse(ctx2.giteeBare, 'refs/heads/main');
    const r2 = await ctx2.runSync({ CREATE_IF_MISSING: 'true', GITEE_REPO: 'missing', GITEE_OWNER: 'some-org' });
    assert.equal(r2.code, 1);
    assert.ok((r2.stderr + r2.stdout).includes('自动建仓仅支持个人账号'));
    assert.ok(!ctx2.server.state.calls.some((c) => c.method === 'POST' && c.pathname === '/api/v5/user/repos'), 'must not POST create for non-personal owner');
    assert.equal(revParse(ctx2.giteeBare, 'refs/heads/main'), mainBefore, 'no push performed after precheck failure');

    const ctx3 = await setup(t);
    ctx3.server.state.repos.clear();
    ctx3.server.state.failCreateRepo = true;
    const r3 = await ctx3.runSync({ CREATE_IF_MISSING: 'true', GITEE_REPO: 'brand-new', GITEE_OWNER: '' });
    assert.equal(r3.code, 1);
    assert.ok(r3.stderr.includes('自动创建 Gitee 仓库'), r3.stderr);
    assert.ok(r3.stderr.includes('create failed simulated'), `API 错误信息应被透出（sanitize_into），实际：${r3.stderr}`);
    assertNoTokenLeak(r3);
  });

  test('新增引用推送失败不污染快照状态，解除拦截后下一轮自动补齐', async (t) => {
    const { ghBare, giteeBare, ghWork, runSync } = await setup(t);
    const mainSha = commitAndPush(ghWork, 'blocked.txt', 'x\n', 'main', 'main');

    const hookDir = path.join(giteeBare, 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    const hookPath = path.join(hookDir, 'pre-receive');
    fs.writeFileSync(hookPath, '#!/bin/sh\necho "protected branch hook declined" >&2\nexit 1\n', 'utf8');
    fs.chmodSync(hookPath, 0o755);

    const r1 = await runSync();
    assert.equal(r1.code, 1, `被拒绝的新增推送必须以非零码退出：\n${r1.stdout}\n${r1.stderr}`);
    assert.equal(revParse(giteeBare, 'refs/heads/main'), null, 'push blocked, Gitee must not have the branch');
    const snap1 = revParse(ghBare, 'refs/gitsync/state') ? git(ghBare, ['show', 'refs/gitsync/state:state']) : '';
    assert.ok(!snap1.includes('branch main 1 0'), `未成功的推送不得记成 (1,0)，否则下轮误判为“对端已删除”：\n${snap1}`);

    fs.rmSync(hookPath);
    const r2 = await runSync();
    assert.equal(r2.code, 0, `解除拦截后应重试成功：\n${r2.stdout}\n${r2.stderr}`);
    assert.equal(revParse(giteeBare, 'refs/heads/main'), mainSha, 'branch must be synced once the push is allowed again');
  });

  test('异常与容错：缺 GITEE_TOKEN 立即失败；默认分支 PATCH 失败仅告警；令牌无效不泄露令牌', async (t) => {
    const ctx = await setup(t);
    commitAndPush(ctx.ghWork, 'x.txt', 'x', 'x', 'main');

    const rMissing = await ctx.runSync({ GITEE_TOKEN: '' });
    assert.equal(rMissing.code, 1);
    assert.ok(rMissing.stderr.includes('GITEE_TOKEN'));
    assert.equal(revParse(ctx.giteeBare, 'refs/heads/main'), null);

    ctx.server.state.repos.get('alice/demo').default_branch = 'master';
    ctx.server.state.failNextDefaultBranchPatch = true;
    const rWarn = await ctx.runSync();
    assert.equal(rWarn.code, 0, `should succeed despite default branch patch failure: ${rWarn.stderr}`);
    assert.ok(rWarn.stderr.includes('对齐 Gitee 默认分支失败'));
    assertNoTokenLeak(rWarn);

    const badToken = 'bad-token-never-print-me-999';
    const rBadTok = await ctx.runSync({ GITEE_TOKEN: badToken, GITEE_AUTH_USER: '' });
    assert.equal(rBadTok.code, 1);
    assertNoTokenLeak(rBadTok, [TEST_TOKEN, TEST_GH_TOKEN, badToken]);
  });

  test('远端拒绝推送（如保护分支/权限拦截）时重试后非零退出并给出排查建议、不泄露令牌', async (t) => {
    const { giteeBare, ghWork, runSync } = await setup(t);
    commitAndPush(ghWork, 'a.txt', 'a', 'a', 'main');

    const hookDir = path.join(giteeBare, 'hooks');
    fs.mkdirSync(hookDir, { recursive: true });
    fs.writeFileSync(path.join(hookDir, 'pre-receive'), '#!/bin/sh\necho "protected branch hook declined" >&2\nexit 1\n', 'utf8');
    fs.chmodSync(path.join(hookDir, 'pre-receive'), 0o755);

    const res = await runSync();
    assert.equal(res.code, 1, 'protected rejection must cause non-zero exit');
    assert.ok((res.stdout + res.stderr).includes('保护分支'), 'should print troubleshooting hint mentioning protected branches');
    assert.equal(res.leftovers.length, 0, 'temporary files cleaned even on hard failure');
    assertNoTokenLeak(res);
  });
});
