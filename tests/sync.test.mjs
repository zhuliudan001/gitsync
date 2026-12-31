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
  installGlobalHooks,
  pushCounterHookBody,
  readPushCalls,
  installReceiveLog,
  installPreReceiveScript,
  toPosixPath,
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

  test('多引用合批：同一 remote 的多分支/标签只发一次批量推送（首轮 push 调用 ≤2）', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, runSync, root } = ctx;

    const pushLog = path.join(root, 'push-calls.log');
    const hooks = installGlobalHooks(root, { 'pre-push': pushCounterHookBody(pushLog) });
    const receive = installReceiveLog(giteeBare, path.join(root, 'gitee-receive.log'));

    const mainSha = commitAndPush(ghWork, 'm.txt', 'm\n', 'main', 'main');
    const branchShas = {};
    for (const name of ['f1', 'f2', 'f3', 'f4']) {
      git(ghWork, ['checkout', '-q', '-B', name, 'main']);
      branchShas[name] = commitAndPush(ghWork, `${name}.txt`, `${name}\n`, name, name);
    }
    git(ghWork, ['checkout', '-q', 'main']);
    const tagSha = createAnnotatedTag(ghWork, 'tag-a', 'annotated a');
    git(ghWork, ['tag', 'tag-b']);
    git(ghWork, ['push', 'origin', 'refs/tags/tag-b']);

    const res = await runSync({ GIT_CONFIG_GLOBAL: hooks.configPath });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);

    // 7 条业务引用合并为 1 次 gitee 推送；状态快照单独 1 次 gh 推送。
    const calls = readPushCalls(pushLog);
    assert.equal(calls.filter((c) => c === 'gitee').length, 1, `gitee 业务引用应合并为 1 次推送，实际：${JSON.stringify(calls)}`);
    assert.equal(calls.filter((c) => c === 'gh').length, 1, `gh 侧仅状态快照 1 次推送，实际：${JSON.stringify(calls)}`);
    assert.ok(calls.length <= 2, `首轮多分支 push 调用总数应 ≤2，实际：${JSON.stringify(calls)}`);

    // 服务端确实只收到一次批量推送，且一次包含全部 7 条 refspec。
    const batches = receive.batches();
    assert.equal(batches.length, 1, `服务端应只收到 1 次推送，实际：${JSON.stringify(batches)}`);
    assert.deepEqual([...batches[0]].sort(), [
      'refs/heads/f1', 'refs/heads/f2', 'refs/heads/f3', 'refs/heads/f4', 'refs/heads/main',
      'refs/tags/tag-a', 'refs/tags/tag-b',
    ]);

    assert.equal(revParse(giteeBare, 'refs/heads/main'), mainSha);
    for (const [name, sha] of Object.entries(branchShas)) {
      assert.equal(revParse(giteeBare, `refs/heads/${name}`), sha);
    }
    assert.equal(revParse(giteeBare, 'refs/tags/tag-a'), tagSha);
    assert.ok(revParse(giteeBare, 'refs/tags/tag-b'));
  });

  test('批量部分成功：一个引用并发被拒（non-ff）不影响同批新引用，失败引用不写快照', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, runSync, root } = ctx;
    const base = seedSharedMain(ctx);

    const pushLog = path.join(root, 'push-calls.log');
    const marker = path.join(root, 'race-fired');
    // 在 Gitee 侧准备一个分叉提交（藏到 refs/tmp/* 下，不属于同步范围）。
    const divWork = cloneRepo(giteeBare, path.join(root, 'diverge-work'));
    fs.writeFileSync(path.join(divWork, 'div.txt'), 'diverge\n', 'utf8');
    git(divWork, ['add', 'div.txt']);
    git(divWork, ['commit', '-m', 'diverge']);
    const diverge = git(divWork, ['rev-parse', 'HEAD']);
    git(divWork, ['push', 'origin', `${diverge}:refs/tmp/diverge`]);

    // GitHub 侧：race 领先 base（正常可快进到 Gitee），late/new1/new2 为新增分支。
    git(ghWork, ['checkout', '-q', '-B', 'race', base]);
    commitAndPush(ghWork, 'race.txt', 'gh\n', 'race advance', 'race');
    git(ghWork, ['checkout', '-q', '-B', 'late', base]);
    commitAndPush(ghWork, 'late.txt', 'late\n', 'late', 'late');
    git(ghWork, ['checkout', '-q', '-B', 'new1', base]);
    const new1 = commitAndPush(ghWork, 'n1.txt', 'n1\n', 'new1', 'new1');
    git(ghWork, ['checkout', '-q', '-B', 'new2', base]);
    const new2 = commitAndPush(ghWork, 'n2.txt', 'n2\n', 'new2', 'new2');
    git(ghWork, ['checkout', '-q', 'main']);

    // Gitee 侧 race 此刻与 base 一致（同步脚本 fetch 看到的就是它）。
    git(giteeWork, ['push', 'origin', `${base}:refs/heads/race`]);

    // fetch 完成后模拟对端并发推进：race 前进到分叉提交，late 被他人抢先创建。
    // 于是本轮批量推送里 race/late 被客户端判定为 non-fast-forward，其余新引用照常成功。
    const hookBody = `if [ "$1" = "prepared" ] && [ ! -f "${marker}" ]; then
  if grep -q 'refs/remotes/gitee/' 2>/dev/null; then
    : > "${marker}"
    env -u GIT_CONFIG_GLOBAL git -C "${toPosixPath(giteeBare)}" update-ref refs/heads/race "${diverge}"
    env -u GIT_CONFIG_GLOBAL git -C "${toPosixPath(giteeBare)}" update-ref refs/heads/late "${diverge}"
  fi
fi
exit 0
`;
    const hooks = installGlobalHooks(root, {
      'pre-push': pushCounterHookBody(pushLog),
      'reference-transaction': hookBody,
    });

    const res = await runSync({ GIT_CONFIG_GLOBAL: hooks.configPath });
    assert.equal(res.code, 0, `并发拒绝不得导致非零退出：\n${res.stdout}\n${res.stderr}`);

    // 同批的两个新引用照常推送成功；被拒绝的引用保持远端原值不被覆盖。
    assert.equal(revParse(giteeBare, 'refs/heads/new1'), new1);
    assert.equal(revParse(giteeBare, 'refs/heads/new2'), new2);
    assert.equal(revParse(giteeBare, 'refs/heads/race'), diverge, '被拒绝的引用不得被覆盖');
    assert.equal(revParse(giteeBare, 'refs/heads/late'), diverge, '被拒绝的新增引用也不得被覆盖');
    assert.ok(res.stdout.includes('被远端拒绝'), `应提示引用级并发拒绝，实际输出：\n${res.stdout}`);

    // 快照只认远端实际状态行：未成功的引用沿用上一轮（首次即 00，不写条目）。
    const snap = git(ghBare, ['show', 'refs/gitsync/state:state']);
    assert.ok(!snap.includes('branch late '), `未成功的推送不得写入快照：\n${snap}`);
    assert.ok(snap.includes('branch new1 1 1'), snap);
    assert.ok(snap.includes('branch new2 1 1'), snap);

    // 有状态行的引用级失败不重试：gitee 只推 1 次。
    const calls = readPushCalls(pushLog);
    assert.equal(calls.filter((c) => c === 'gitee').length, 1, `引用级失败不得整批重试：${JSON.stringify(calls)}`);
  });

  test('批量中的 up-to-date 状态行按成功处理并回填 (1,1)', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, runSync, root } = ctx;
    const base = seedSharedMain(ctx);

    // GitHub 新增 already（Gitee 没有）、race（领先 base）与全新分支 fresh；
    // 对端在 fetch 之后又把 already 变成同内容（up-to-date）、race 推进到分叉提交（non-ff）。
    git(ghWork, ['push', 'origin', `${base}:refs/heads/already`]);
    git(ghWork, ['checkout', '-q', '-B', 'race', base]);
    commitAndPush(ghWork, 'race.txt', 'gh\n', 'race advance', 'race');
    git(ghWork, ['checkout', '-q', '-B', 'fresh', 'main']);
    const fresh = commitAndPush(ghWork, 'fresh.txt', 'fresh\n', 'fresh', 'fresh');
    git(ghWork, ['checkout', '-q', 'main']);
    git(giteeWork, ['push', 'origin', `${base}:refs/heads/race`]);

    const divWork = cloneRepo(giteeBare, path.join(root, 'diverge-work'));
    fs.writeFileSync(path.join(divWork, 'div.txt'), 'diverge\n', 'utf8');
    git(divWork, ['add', 'div.txt']);
    git(divWork, ['commit', '-m', 'diverge']);
    const diverge = git(divWork, ['rev-parse', 'HEAD']);
    git(divWork, ['push', 'origin', `${diverge}:refs/tmp/diverge`]);

    // 同一批次里同时出现 `=`（already）、`*`（fresh）与 `!`（race），必须逐条解析。
    const marker = path.join(root, 'dup-created');
    const hookBody = `if [ "$1" = "prepared" ] && [ ! -f "${marker}" ]; then
  if grep -q 'refs/remotes/gitee/' 2>/dev/null; then
    : > "${marker}"
    env -u GIT_CONFIG_GLOBAL git -C "${toPosixPath(giteeBare)}" update-ref refs/heads/already "${base}"
    env -u GIT_CONFIG_GLOBAL git -C "${toPosixPath(giteeBare)}" update-ref refs/heads/race "${diverge}"
  fi
fi
exit 0
`;
    const pushLog = path.join(root, 'push-calls.log');
    const hooks = installGlobalHooks(root, {
      'pre-push': pushCounterHookBody(pushLog),
      'reference-transaction': hookBody,
    });

    const res = await runSync({ GIT_CONFIG_GLOBAL: hooks.configPath });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    assert.equal(revParse(giteeBare, 'refs/heads/already'), base);
    assert.equal(revParse(giteeBare, 'refs/heads/fresh'), fresh);
    assert.equal(revParse(giteeBare, 'refs/heads/race'), diverge, '被拒绝的引用不得被覆盖');
    assert.ok(
      res.stdout.includes('已推送 新增分支 already'),
      `up-to-date（=）状态行必须按成功处理，实际输出：\n${res.stdout}`,
    );
    const snap = git(ghBare, ['show', 'refs/gitsync/state:state']);
    assert.ok(snap.includes('branch already 1 1'), snap);
    assert.ok(snap.includes('branch fresh 1 1'), snap);
    assert.ok(snap.includes('branch race 1 1'), snap);
    assert.equal(readPushCalls(pushLog).filter((c) => c === 'gitee').length, 1);
  });

  test('保护分支整批拒绝：同批全部引用硬失败、不重试、快照不污染', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, runSync, root } = ctx;

    commitAndPush(ghWork, 'a.txt', 'a\n', 'main', 'main');
    for (const b of ['p1', 'p2']) {
      git(ghWork, ['checkout', '-q', '-B', b, 'main']);
      commitAndPush(ghWork, `${b}.txt`, `${b}\n`, b, b);
    }
    git(ghWork, ['checkout', '-q', 'main']);
    git(ghWork, ['tag', 'v1']);
    git(ghWork, ['push', 'origin', 'refs/tags/v1']);

    installPreReceiveScript(giteeBare, '#!/bin/sh\necho "protected branch: push declined" >&2\nexit 1\n');
    const pushLog = path.join(root, 'push-calls.log');
    const hooks = installGlobalHooks(root, { 'pre-push': pushCounterHookBody(pushLog) });

    const res = await runSync({ GIT_CONFIG_GLOBAL: hooks.configPath });
    assert.equal(res.code, 1, `整批拒绝必须以非零码退出：\n${res.stdout}\n${res.stderr}`);
    assert.ok((res.stdout + res.stderr).includes('保护分支'));
    for (const ref of ['refs/heads/main', 'refs/heads/p1', 'refs/heads/p2', 'refs/tags/v1']) {
      assert.equal(revParse(giteeBare, ref), null, `${ref} 不得被写入`);
    }

    // 确定性拒绝不污染快照：首次出现的引用沿用 (0,0)，不产生条目。
    const stateSha = revParse(ghBare, 'refs/gitsync/state');
    const snap = stateSha ? git(ghBare, ['show', 'refs/gitsync/state:state']) : '';
    for (const name of ['main', 'p1', 'p2']) {
      assert.ok(!snap.includes(`branch ${name} `), `快照不应记录失败引用 ${name}：\n${snap}`);
    }
    assert.ok(!snap.includes('tag v1 '), snap);

    const calls = readPushCalls(pushLog);
    assert.equal(calls.filter((c) => c === 'gitee').length, 1, `确定性拒绝不得重试：${JSON.stringify(calls)}`);
    assertNoTokenLeak(res);
  });

  test('连接级失败整批重试：首次失败后重试成功，持续失败最多重试 3 次', async (t) => {
    // 场景 A：首次 gitee 推送“网络”失败，第 2 次成功。
    const ctxA = await setup(t);
    const pushLogA = path.join(ctxA.root, 'push-calls-a.log');
    const markerA = path.join(ctxA.root, 'fail-once');
    const hooksA = installGlobalHooks(ctxA.root, {
      'pre-push': `printf '%s\\n' "\${1-unknown}" >> "${toPosixPath(pushLogA)}"
if [ "$1" = "gitee" ] && [ ! -f "${markerA}" ]; then
  : > "${markerA}"
  echo "error: RPC failed; curl 56 OpenSSL SSL_read: Connection reset by peer, errno 104" >&2
  exit 1
fi
exit 0
`,
    });
    const mainA = commitAndPush(ctxA.ghWork, 'a.txt', 'a\n', 'main', 'main');
    const rA = await ctxA.runSync({ GIT_CONFIG_GLOBAL: hooksA.configPath });
    assert.equal(rA.code, 0, `首次连接失败后应整批重试成功：\n${rA.stdout}\n${rA.stderr}`);
    assert.equal(revParse(ctxA.giteeBare, 'refs/heads/main'), mainA);
    assert.equal(
      readPushCalls(pushLogA).filter((c) => c === 'gitee').length,
      2,
      `连接级失败应整批重试（首次失败 + 重试成功 = 2 次）：${JSON.stringify(readPushCalls(pushLogA))}`,
    );

    // 场景 B：gitee 推送持续“网络”失败 → 最多 3 次后硬失败。
    const ctxB = await setup(t);
    const pushLogB = path.join(ctxB.root, 'push-calls-b.log');
    const hooksB = installGlobalHooks(ctxB.root, {
      'pre-push': `printf '%s\\n' "\${1-unknown}" >> "${toPosixPath(pushLogB)}"
if [ "$1" = "gitee" ]; then
  echo "error: RPC failed; curl 56 OpenSSL SSL_read: Connection reset by peer, errno 104" >&2
  exit 1
fi
exit 0
`,
    });
    commitAndPush(ctxB.ghWork, 'b.txt', 'b\n', 'main', 'main');
    const rB = await ctxB.runSync({ GIT_CONFIG_GLOBAL: hooksB.configPath });
    assert.equal(rB.code, 1, '重试耗尽必须以非零码退出');
    assert.equal(revParse(ctxB.giteeBare, 'refs/heads/main'), null);
    assert.equal(
      readPushCalls(pushLogB).filter((c) => c === 'gitee').length,
      3,
      `连接级失败最多重试 3 次：${JSON.stringify(readPushCalls(pushLogB))}`,
    );
  });

  test('状态快照与同 remote 的业务引用合并到一次批量推送（分叉合并场景共 2 次推送）', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, giteeWork, runSync, root } = ctx;
    const base = seedSharedMain(ctx);

    const pushLog = path.join(root, 'push-calls.log');
    const hooks = installGlobalHooks(root, { 'pre-push': pushCounterHookBody(pushLog) });
    const ghReceive = installReceiveLog(ghBare, path.join(root, 'gh-receive.log'));

    commitAndPush(ghWork, 'from-gh.txt', 'gh\n', 'gh side', 'main');
    git(giteeWork, ['checkout', '-q', '-B', 'main', base]);
    commitAndPush(giteeWork, 'from-gitee.txt', 'gitee\n', 'gitee side', 'main');
    ghReceive.reset();

    const res = await runSync({ GIT_CONFIG_GLOBAL: hooks.configPath });
    assert.equal(res.code, 0, `${res.stdout}\n${res.stderr}`);
    const shaGh = revParse(ghBare, 'refs/heads/main');
    assert.ok(shaGh && shaGh === revParse(giteeBare, 'refs/heads/main'), '两端必须收敛到同一合并提交');

    const calls = readPushCalls(pushLog);
    assert.equal(calls.filter((c) => c === 'gh').length, 1, `gh 业务引用与状态快照应合并为 1 次推送：${JSON.stringify(calls)}`);
    assert.equal(calls.filter((c) => c === 'gitee').length, 1, `gitee 业务引用应为 1 次推送：${JSON.stringify(calls)}`);
    assert.equal(calls.length, 2, `本轮应只有 2 次推送调用：${JSON.stringify(calls)}`);

    const batches = ghReceive.batches();
    assert.equal(batches.length, 1, `gh 只应收到 1 次推送：${JSON.stringify(batches)}`);
    assert.deepEqual([...batches[0]].sort(), ['refs/gitsync/state', 'refs/heads/main']);
  });

  test('Gitee 预检遇 429/5xx 退避重试后成功完成同步', async (t) => {
    const ctx = await setup(t);
    const { giteeBare, ghWork, server, runSync } = ctx;
    const mainSha = commitAndPush(ghWork, 'a.txt', 'a\n', 'main', 'main');
    // /user 首次 429（限流），目标仓库检查首次 503（服务端故障）：都属于可重试的瞬时失败。
    server.state.userStatuses = [429];
    server.state.repoGetStatuses = [503];

    const res = await runSync({
      GITEE_OWNER: '',
      GITEE_AUTH_USER: '',
      CREATE_IF_MISSING: 'true',
      GITSYNC_API_RETRY_DELAYS: '1 1 1',
    });
    assert.equal(res.code, 0, `限流应重试而非直接失败：\n${res.stdout}\n${res.stderr}`);
    assert.equal(revParse(giteeBare, 'refs/heads/main'), mainSha, '重试后同步应正常完成');
    assert.equal(
      server.state.calls.filter((c) => c.pathname === '/api/v5/user').length,
      2,
      '/user 应在 429 后重试一次',
    );
    // 预检（1 次 503 + 1 次重试）之外，后续默认分支对齐还会再查一次仓库信息。
    assert.ok(
      server.state.calls.filter((c) => c.pathname === '/api/v5/repos/alice/demo' && c.method === 'GET').length >= 2,
      '目标仓库检查应在 503 后重试',
    );
    assert.ok(res.stderr.includes('HTTP 429'), `应提示 429 限流并声明将重试：\n${res.stderr}`);
    assert.ok(res.stderr.includes('HTTP 503'), `应提示 503 服务端故障并声明将重试：\n${res.stderr}`);
    assertNoTokenLeak(res);
  });

  test('Gitee 预检持续 429：重试耗尽后明确报错且不写快照', async (t) => {
    const ctx = await setup(t);
    const { ghBare, giteeBare, ghWork, server, runSync } = ctx;
    commitAndPush(ghWork, 'a.txt', 'a\n', 'main', 'main');
    server.state.userStatuses = [429, 429, 429, 429];

    const res = await runSync({
      GITEE_OWNER: '',
      GITEE_AUTH_USER: '',
      GITSYNC_API_RETRY_DELAYS: '1 1 1',
    });
    assert.equal(res.code, 1, '重试耗尽必须以非零码退出');
    assert.equal(
      server.state.calls.filter((c) => c.pathname === '/api/v5/user').length,
      4,
      '应为首次 + 3 次重试',
    );
    assert.ok(res.stderr.includes('429') && res.stderr.includes('限流'), `应明确说明是限流问题：\n${res.stderr}`);
    assert.equal(revParse(ghBare, 'refs/gitsync/state'), null, '预检失败不得写入状态快照');
    assert.deepEqual(readRefsState(giteeBare), [], '预检失败不得推送任何引用');
    assertNoTokenLeak(res);
  });

  test('Gitee 预检 401：不重试、立即失败并给出令牌指引', async (t) => {
    const ctx = await setup(t);
    const { ghWork, server, runSync } = ctx;
    commitAndPush(ghWork, 'a.txt', 'a\n', 'main', 'main');
    server.state.userStatuses = [401];

    const started = Date.now();
    // 退避给到 5s：只要发生一次重试，耗时就必然超过下面的阈值。
    const res = await runSync({
      GITEE_OWNER: '',
      GITEE_AUTH_USER: '',
      GITSYNC_API_RETRY_DELAYS: '5 5 5',
    });
    const elapsed = Date.now() - started;
    assert.equal(res.code, 1, '401 属于确定性失败，必须退出非零');
    assert.equal(
      server.state.calls.filter((c) => c.pathname === '/api/v5/user').length,
      1,
      '401 不得重试',
    );
    assert.ok(elapsed < 5000, `401 必须立即失败、不得等待退避（实际 ${elapsed}ms）`);
    assert.ok(res.stderr.includes('HTTP 401'), `错误信息应包含 HTTP 状态码：\n${res.stderr}`);
    assert.ok(res.stderr.includes('令牌'), `错误信息应给出令牌权限指引：\n${res.stderr}`);
    assert.ok(!res.stderr.includes('后重试'), `确定性失败不应出现重试提示：\n${res.stderr}`);
    assertNoTokenLeak(res);
  });

  test('Gitee API 网络不可达（curl 000）：退避重试 3 次后报网络错误', async (t) => {
    const ctx = await setup(t);
    const { ghWork, runSync } = ctx;
    commitAndPush(ghWork, 'a.txt', 'a\n', 'main', 'main');

    const res = await runSync({
      GITEE_OWNER: '',
      GITEE_AUTH_USER: '',
      GITEE_BASE_URL: 'http://127.0.0.1:1',
      GITSYNC_API_RETRY_DELAYS: '1 1 1',
    });
    assert.equal(res.code, 1, '网络不可达在重试耗尽后必须非零退出');
    assert.equal(
      (res.stderr.match(/后重试（第/g) || []).length,
      3,
      `连接级失败应重试 3 次：\n${res.stderr}`,
    );
    assert.ok(res.stderr.includes('HTTP 000'), `应报告网络错误码：\n${res.stderr}`);
    assert.ok(res.stderr.includes('网络不可达或超时'), `应明确说明是网络问题：\n${res.stderr}`);
    assertNoTokenLeak(res);
  });
});
