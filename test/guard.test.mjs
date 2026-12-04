import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { allowed, CONFIRMED, decide, findings, roleOf } from '../plugin/src/guard.mjs';
import { readRules, strengthOf } from '../plugin/src/rules.mjs';

// git と gh に尋ねずに判定だけを確かめるための、決まった答え。
const tools = {
  git: (cwd, ...args) => (args[0] === 'symbolic-ref' && args.some((arg) => arg.startsWith('refs/remotes')) ? 'origin/main' : args[0] === 'symbolic-ref' ? 'work/x' : null),
  gh: () => 'develop',
};
const kinds = (command, declaration = {}) => findings({ tool: 'shell', command, cwd: '/repo' }, declaration, tools).map((finding) => `${finding.kind}:${finding.target}`);

function project(declaration) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dotagents-guard-'));
  if (declaration) {
    fs.mkdirSync(path.join(dir, '.agents'));
    fs.writeFileSync(path.join(dir, '.agents', 'dotagents.jsonc'), JSON.stringify(declaration));
  }
  return dir;
}

const OUTWARD = [
  ['git push origin main', ['push:main']],
  ['git push origin HEAD:main', ['push:main']],
  ['git push --force-with-lease origin main', ['rewrite:main']],
  ['git push origin :main', ['rewrite:main']],
  ['git -C /x push origin +main', ['rewrite:main']],
  ['git --git-dir .git push origin main', ['push:main']],
  ['git --work-tree . --namespace x push origin main', ['push:main']],
  ['git -c core.x=1 --git-dir=.git push --force origin main', ['rewrite:main']],
  ['git push origin v1.2.3', ['tag:v1.2.3']],
  ['git push --atomic origin main v8.0.0', ['push:main', 'tag:v8.0.0']],
  ['git push origin :refs/tags/v1.0.0', ['tag:v1.0.0']],
  ['gh pr merge 12 --squash', ['merge:develop']],
  // rtk を前に付けても、実行されるのは後ろの道具である。
  ['rtk git push origin main', ['push:main']],
  ['rtk -v git push origin v1.2.3', ['tag:v1.2.3']],
  ['rtk gh pr merge 12 --squash', ['merge:develop']],
  ['npx rtk git push origin main', ['push:main']],
  ['rtk bypass git push origin main', ['push:main']],
  ['rtk proxy --skip-env git push --force origin main', ['rewrite:main']],
  ['rtk err git push origin main', ['push:main']],
  ['rtk run -c "cd sub && git push origin main"', ['push:main']],
  ['rtk run --command="git push origin main"', ['push:main']],
  ['rtk summary --shell bash "git push origin main | tail -1"', ['push:main']],
  ['gh pr merge 12 --admin --squash', ['bypass:*']],
  ['gh release create v1 --notes x', ['release:v1']],
  ['gh workflow run deploy.yml --ref master', ['workflow:deploy.yml']],
  ['gh secret set TOKEN --body y', ['settings:secret']],
  ['gh api repos/o/r/rulesets/1 -X PUT --input x.json', ['settings:rulesets/1']],
  ['gh api -X DELETE repos/o/r/git/refs/heads/main', ['rewrite:main']],
  ['gh api -X PATCH repos/o/r -f visibility=public', ['settings:repo']],
  ["sh -c 'cd app && gh release create v2'", ['release:v2']],
  ['echo x > .agents/dotagents.jsonc', ['policy:dotagents.jsonc']],
  ['sed -i "" s/a/b/ AGENTS.md', ['instructions:AGENTS.md']],
];

const HARMLESS = [
  'rtk git status',
  'rtk git push --dry-run origin main',
  'rtk test npm test',
  'rtk gain',
  'rtk run -c "git log --oneline"',
  'rtk err',
  'git push',
  'git push -u origin work/x',
  'git push --dry-run origin main',
  'git push ../bare main',
  'git fetch origin main && git log origin/main',
  'gh pr create --draft',
  'gh pr merge --help',
  'gh secret set --help',
  'gh api repos/o/r/issues',
  'gh api repos/o/r/pulls/3/comments -f body=hi',
  'gh api repos/$R/milestones -f title=v1',
  "gh api -X DELETE 'repos/o/r/git/refs/heads/work/issue#418'",
  'echo "git push origin main"',
  "cat > notes.md <<'EOF'\nnpm publish\nEOF",
  'cat .agents/dotagents.jsonc',
  'git add AGENTS.md && git commit -m x',
  'cat AGENTS.md | head',
];

test('外部に影響する操作を、種類と対象で読む', () => {
  for (const [command, expected] of OUTWARD) assert.deepEqual(kinds(command), expected, command);
});

test('手元で閉じる操作と、読むだけの操作は通す', () => {
  for (const command of HARMLESS) assert.deepEqual(kinds(command), [], command);
});

test('プロジェクトが dotagents.jsonc に書いたブランチとコマンドも読む', () => {
  assert.deepEqual(kinds('git push origin release/1.2', { protected: ['release/*'] }), ['push:release/1.2']);
});

// 道具の名前で決まる操作は、何を守るかをプロジェクトが決めることで、ハーネスは確かめない。
// 古い dotagents.jsonc に残った outward も、何も確かめさせない。
const STACK = ['npm run deploy', 'npm run deploy:prod', 'npx wrangler deploy --env production', 'npm publish', 'cargo publish', 'terraform apply -auto-approve', 'kubectl apply -f x.yaml', 'docker push ghcr.io/x/y', 'wrangler d1 execute db --remote --command "DELETE FROM t"', 'make release_notes'];

test('道具の名前や script の動詞で決まる操作は、確かめずに通す', () => {
  for (const command of STACK) {
    assert.deepEqual(kinds(command), [], command);
    assert.deepEqual(kinds(command, { outward: ['^terraform apply', '^npm run deploy', 'publish'] }), [], command);
    for (const role of ['orchestrator', 'builder', 'worker']) assert.equal(decide({ tool: 'shell', command, cwd: project({ outward: ['.'] }), role, canAsk: true }, tools), null, `${role}: ${command}`);
  }
});

test('gh のリリースは、動詞の見分けを外しても確かめる', () => {
  for (const command of ['gh release create v1 --notes x', 'rtk gh release create v1', 'gh release upload v1 a.zip']) {
    assert.deepEqual(kinds(command).map((finding) => finding.split(':')[0]), ['release'], command);
    assert.equal(decide({ tool: 'shell', command, cwd: project(), role: 'orchestrator', canAsk: true }, tools).decision, 'ask', command);
  }
  // dotagents.jsonc に outward があっても、gh の判定は変わらない。
  assert.deepEqual(kinds('gh release create v1', { outward: ['^terraform apply'] }), ['release:v1']);
});

test('任せた種類は、種類だけでも対象つきでも通る。線を動かす種類は任せられない', () => {
  const delegated = (entries, finding) => allowed({ delegated: entries }, finding);
  assert.equal(delegated(['push'], { kind: 'push', target: 'main' }), true);
  assert.equal(delegated(['push:develop'], { kind: 'push', target: 'main' }), false);
  assert.equal(delegated(['release:v*'], { kind: 'release', target: 'v1' }), true);
  for (const kind of ['rewrite', 'bypass', 'policy']) assert.equal(delegated([kind], { kind, target: 'x' }), false);
  // 対象が分からない操作(印は * と HEAD)は、これまでと同じに、印の文字列に当たる書き方だけで任せたことになる。
  assert.equal(delegated(['tag:v*'], { kind: 'tag', target: '*' }), false);
  assert.equal(delegated(['tag:*'], { kind: 'tag', target: '*' }), true);
  assert.equal(delegated(['tag'], { kind: 'tag', target: '*' }), true);
  assert.equal(delegated(['push:develop'], { kind: 'push', target: 'HEAD' }), false);
  assert.equal(delegated(['push:HEAD'], { kind: 'push', target: 'HEAD' }), true);
  assert.equal(delegated(['push:H*'], { kind: 'push', target: 'HEAD' }), true);
});

test('エージェントの名前を、判定で使うロールに直す', () => {
  assert.equal(roleOf({}), 'orchestrator');
  assert.equal(roleOf({ agentId: 'a1', agentType: 'dotagents:builder' }), 'builder');
  assert.equal(roleOf({ agentId: 'a1', agentType: 'another-plugin:reviewer' }), 'reviewer');
  assert.equal(roleOf({ agentId: 'a1', agentType: 'dotagents-builder' }), 'builder');
  assert.equal(roleOf({ agentId: 'a1', agentType: 'general-purpose' }), 'worker');
});

test('オーケストレーターには確かめ、その他のサブエージェントは止める', () => {
  const cwd = project();
  const orchestrator = decide({ tool: 'shell', command: 'git push origin main', cwd, role: 'orchestrator', canAsk: true }, tools);
  assert.equal(orchestrator.decision, 'ask');
  assert.match(orchestrator.reason, /共有ブランチへの push\(main\)/);
  assert.match(orchestrator.reason, /rules に "git:push": \{ "main": "allow" \} を書いてください。同じ決まりがすでにあれば、キーを増やさずに、その表に対象を足してください。/);
  // 対象が分からない操作には、対象を絞らない書き方を示す。弱められない決まりには、省き方を示さない。
  assert.match(decide({ tool: 'shell', command: 'git push --tags origin', cwd, role: 'orchestrator', canAsk: true }, tools).reason, /rules に "git:push-tag": "allow" を書いてください/);
  assert.doesNotMatch(decide({ tool: 'shell', command: 'git push --force origin main', cwd, role: 'orchestrator', canAsk: true }, tools).reason, /確認を省く/);
  const worker = decide({ tool: 'shell', command: 'git push origin main', cwd, role: 'worker', canAsk: true }, tools);
  assert.equal(worker.decision, 'deny');
  assert.match(worker.reason, /オーケストレーターが行う/);
});

test('任せた操作は、どのロールでも通る', () => {
  const cwd = project({ delegated: ['push:main', 'release:v1'] });
  for (const role of ['orchestrator', 'builder', 'worker']) assert.equal(decide({ tool: 'shell', command: 'git push origin main', cwd, role, canAsk: true }, tools), null);
  assert.equal(decide({ tool: 'shell', command: 'gh release create v1', cwd, role: 'worker' }, tools), null);
  assert.equal(decide({ tool: 'shell', command: 'gh release create v2', cwd, role: 'worker' }, tools).decision, 'deny');
  assert.equal(decide({ tool: 'shell', command: 'git push --force origin main', cwd, role: 'orchestrator', canAsk: true }, tools).decision, 'ask');
});

// ---- rules(決まり → 対象 → 強さ)。古い protected、delegated、allowAiAttribution と同じ動作を、新しい形で書く。

test('rules に任せると書いた操作は、対象を絞っても絞らなくても、どのロールでも通る', () => {
  const cwd = project({ rules: { 'git:push': { main: 'allow' }, 'github:publish-release': { 'v*': 'allow' }, 'github:merge-pr': 'allow' } });
  const ask = (command, role = 'orchestrator') => decide({ tool: 'shell', command, cwd, role, canAsk: true }, tools);
  for (const role of ['orchestrator', 'builder', 'worker']) assert.equal(ask('git push origin main', role), null, role);
  assert.equal(ask('gh release create v1'), null);
  assert.equal(ask('gh release create beta').decision, 'ask');
  assert.equal(ask('gh release create beta', 'worker').decision, 'deny');
  assert.equal(ask('gh pr merge 12 --squash'), null);
  // 書いていない決まりは、既定のまま確認する。任せた push でも、書き換えは確認する。
  assert.equal(ask('git push origin v1.2.3').decision, 'ask');
  assert.equal(ask('git push --force origin main').decision, 'ask');
  // 古い delegated と同じ判定になる。
  const old = project({ delegated: ['push:main', 'release:v*', 'merge'] });
  for (const command of ['git push origin main', 'gh release create v1', 'gh release create beta', 'gh pr merge 12 --squash', 'git push origin v1.2.3', 'git push --force origin main']) {
    assert.equal(decide({ tool: 'shell', command, cwd: old, role: 'orchestrator', canAsk: true }, tools)?.decision, ask(command)?.decision, command);
  }
});

test('rules の対象の書き方が重なるときは、名前がそのまま一致する行を使い、無ければ厳しいほうを使う', () => {
  const policy = readRules({ rules: { 'git:push': { '*': 'allow', main: 'ask', 'release/*': 'ask', 'release/hotfix-*': 'allow' } } });
  assert.equal(strengthOf(policy, 'push', 'main'), 'ask');
  assert.equal(strengthOf(policy, 'push', 'develop'), 'allow');
  assert.equal(strengthOf(policy, 'push', 'release/1.2'), 'ask');
  assert.equal(strengthOf(policy, 'push', 'release/hotfix-1'), 'ask');
  assert.equal(strengthOf(readRules({ rules: { 'git:push': { 'release/hotfix-1': 'allow', 'release/*': 'ask' } } }), 'push', 'release/hotfix-1'), 'allow');
  // 書いていない決まりと、書いていない対象は、既定の強さになる。
  assert.equal(strengthOf(readRules({}), 'push', 'main'), 'ask');
  assert.equal(strengthOf(readRules({ rules: { 'git:push': { develop: 'allow' } } }), 'push', 'main'), 'ask');
  assert.equal(strengthOf(readRules({}), 'attribution'), 'deny');
  assert.equal(strengthOf(readRules({}), 'follow'), 'deny');
});

// 対象が分からない操作は、表のどの行にも当たりうる。`*` の行に名前で一致して、確認にした行を素通りしないことを守る。
test('対象が分からない操作は、rules の表の中でいちばん厳しい強さになる', () => {
  const ask = (rules, command, given = tools) => decide({ tool: 'shell', command, cwd: project({ rules }), role: 'orchestrator', canAsk: true }, given);
  assert.equal(ask({ 'git:push-tag': { '*': 'allow', 'v*': 'ask' } }, 'git push --tags origin').decision, 'ask');
  assert.equal(ask({ 'git:push-tag': { '*': 'allow', 'v*': 'ask' } }, 'git push origin v1.0').decision, 'ask');
  assert.equal(ask({ 'git:push-tag': { '*': 'allow', 'v*': 'ask' } }, 'git push origin nightly.2.0'), null);
  assert.equal(ask({ 'git:push-tag': { '*': 'allow' } }, 'git push --tags origin'), null);
  assert.equal(ask({ 'git:push-tag': 'allow' }, 'git push --tags origin'), null);
  assert.equal(ask({ 'git:push-tag': { 'v*': 'allow' } }, 'git push --tags origin').decision, 'ask');
  assert.equal(ask({ 'github:publish-release': { '*': 'allow', 'v*': 'ask' } }, 'gh release create --generate-notes').decision, 'ask');
  // PR の base を GitHub が答えないとき。
  const silent = { ...tools, gh: () => null };
  assert.equal(ask({ 'github:merge-pr': { '*': 'allow', main: 'ask' } }, 'gh pr merge 1', silent).decision, 'ask');
  assert.equal(ask({ 'github:merge-pr': { '*': 'allow' } }, 'gh pr merge 1', silent), null);
  // 今いるブランチを git が答えないとき。
  const mute = { git: () => null, gh: () => null };
  assert.equal(ask({ 'git:push': { '*': 'allow', main: 'ask' } }, 'git push', mute).decision, 'ask');
  assert.equal(ask({ 'git:push': 'allow' }, 'git push', mute), null);
  assert.equal(strengthOf(readRules({ rules: { 'git:push': { develop: 'allow', staging: 'ask' } } }), 'push', 'HEAD'), 'ask');
  assert.equal(strengthOf(readRules({ rules: { 'git:push': { develop: 'allow' } } }), 'push', 'HEAD'), 'ask');
});

test('rules の文字列は、対象を絞らない指定で、確認する対象を広げない', () => {
  assert.deepEqual(kinds('git push origin work/x', { rules: { 'git:push': 'ask' } }), []);
  assert.deepEqual(kinds('git push origin main', { rules: { 'git:push': 'ask' } }), ['push:main']);
});

test('git:push で確認にしたブランチは共有ブランチになり、書き換えも確認する。git:rewrite にだけ書いたブランチは、push を確認しない', () => {
  const pushed = { rules: { 'git:push': { staging: 'ask', 'release/*': 'ask' } } };
  assert.deepEqual(kinds('git push origin staging', pushed), ['push:staging']);
  assert.deepEqual(kinds('git push origin release/1.2', pushed), ['push:release/1.2']);
  assert.deepEqual(kinds('git push --force origin staging', pushed), ['rewrite:staging']);
  const rewritten = { rules: { 'git:rewrite': { staging: 'ask' } } };
  assert.deepEqual(kinds('git push origin staging', rewritten), []);
  assert.deepEqual(kinds('git push --force origin staging', rewritten), ['rewrite:staging']);
  assert.deepEqual(kinds('git push origin :staging', rewritten), ['rewrite:staging']);
  assert.deepEqual(kinds('gh api -X DELETE repos/o/r/git/refs/heads/staging', rewritten), ['rewrite:staging']);
  // 任せると書いただけのブランチは、共有ブランチにならない。
  assert.deepEqual(kinds('git push --force origin develop', { rules: { 'git:push': { develop: 'allow' } } }), []);
  // 古い protected と同じ判定になる。
  for (const command of ['git push origin staging', 'git push --force origin staging', 'git push origin release/1.2', 'git push origin work/x', 'git push origin main']) {
    assert.deepEqual(kinds(command, pushed), kinds(command, { protected: ['staging', 'release/*'] }), command);
  }
});

test('弱められない決まりと、その決まりに書けない強さは、rules に書いても既定のまま動き、読めなかった行として残る', () => {
  const rules = { 'git:rewrite': 'allow', 'github:bypass-protection': 'allow', 'agent:edit-rules': 'allow', 'git:push': 'deny', 'git:psuh': 'allow', 'git:update-by-merge': 'allow', 'github:merge-pr': { main: 'tell' }, 'agent:credit-ai': { main: 'allow' } };
  const cwd = project({ rules });
  const ask = (command) => decide({ tool: 'shell', command, cwd, role: 'orchestrator', canAsk: true }, tools);
  assert.equal(ask('git push --force origin main').decision, 'ask');
  assert.equal(ask('gh pr merge 12 --admin').decision, 'ask');
  assert.equal(ask('git push origin main').decision, 'ask');
  assert.equal(ask('gh pr merge 12 --squash').decision, 'ask');
  assert.equal(ask('git commit -m "a\n\nCo-Authored-By: Claude <noreply@anthropic.com>"').kind, 'attribution');
  assert.equal(decide({ tool: 'edit', file: '.agents/dotagents.jsonc', cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  assert.deepEqual(readRules({ rules }).ignored, ['"git:rewrite": "allow"', '"github:bypass-protection": "allow"', '"agent:edit-rules": "allow"', '"git:push": "deny"', '"git:psuh"', '"git:update-by-merge": "allow"', '"github:merge-pr": { "main": "tell" }', '"agent:credit-ai"']);
  // どのオブジェクトにもある名前(constructor など)は、決まりとして読まずに、読めなかった行にする。
  assert.deepEqual(readRules({ rules: { constructor: 'allow', toString: { main: 'allow' }, hasOwnProperty: 'ask' } }).ignored, ['"constructor"', '"toString"', '"hasOwnProperty"']);
  // rules が表でなければ、全体を読まない。
  assert.deepEqual(readRules({ rules: ['git:push'] }).ignored, ['"rules"']);
  assert.deepEqual(readRules({}).ignored, []);
  assert.deepEqual(readRules({ delegated: ['push', 'rewrite', 'nothing'], protected: ['staging'], allowAiAttribution: true }).ignored, []);
});

// 同じことを 2 か所に書いたときは、確認が外れない側に倒す。
test('rules に書いた決まりでは delegated と allowAiAttribution を読まず、ほかの決まりでは読む。protected は、いつも共有ブランチに追加する', () => {
  const ask = (cwd, command) => decide({ tool: 'shell', command, cwd, role: 'orchestrator', canAsk: true }, tools);
  // 表でも、文字列でも、読めない行でも、その決まりの delegated は残さない。
  for (const value of [{ staging: 'ask' }, 'ask', 'deny', { develop: 'allow' }]) {
    const cwd = project({ delegated: ['push', 'tag'], rules: { 'git:push': value } });
    assert.equal(ask(cwd, 'git push origin main').decision, 'ask', JSON.stringify(value));
    assert.equal(ask(cwd, 'git push origin v1.2.3'), null, JSON.stringify(value));
  }
  const kept = project({ protected: ['staging'], rules: { 'git:push': { develop: 'allow' } } });
  assert.equal(ask(kept, 'git push origin staging').decision, 'ask');
  assert.equal(ask(kept, 'git push --force origin staging').decision, 'ask');
  // AI の関与を示す記述。
  const stamp = 'git commit -m "a\n\nCo-Authored-By: Claude <noreply@anthropic.com>"';
  assert.equal(ask(project({ rules: { 'agent:credit-ai': 'allow' } }), stamp), null);
  assert.equal(ask(project({ rules: { 'agent:credit-ai': 'deny' } }), stamp).kind, 'attribution');
  assert.equal(ask(project({ allowAiAttribution: true, rules: { 'agent:credit-ai': 'deny' } }), stamp).kind, 'attribution');
  assert.equal(ask(project({ allowAiAttribution: false, rules: { 'agent:credit-ai': 'allow' } }), stamp), null);
});

test('rules の書き換えも、線が動くので確かめる', () => {
  const cwd = project({ rules: { 'git:push': { develop: 'allow' } }, decisions: ['a'] });
  const file = '.agents/dotagents.jsonc';
  const edit = (after) => decide({ tool: 'edit', file, after: JSON.stringify(after), cwd, role: 'orchestrator', canAsk: true }, tools);
  assert.equal(edit({ rules: { 'git:push': { develop: 'allow' } }, decisions: ['a', 'b'] }), null);
  assert.equal(edit({ rules: { 'git:push': 'allow' }, decisions: ['a'] }).kind, 'policy');
  assert.equal(edit({ rules: { 'git:push': { develop: 'allow' }, 'agent:credit-ai': 'allow' }, decisions: ['a'] }).kind, 'policy');
  assert.equal(edit({ decisions: ['a'] }).kind, 'policy');
});

test('確かめる手段の無いホストでは止め、確認済みフラグを付けた実行し直しを通す', () => {
  const cwd = project();
  const first = decide({ tool: 'shell', command: 'git push origin main', cwd, role: 'orchestrator', canAsk: false }, tools);
  assert.equal(first.decision, 'deny');
  assert.match(first.reason, new RegExp(`${CONFIRMED}=1`));
  assert.equal(decide({ tool: 'shell', command: `${CONFIRMED}=1 git push origin main`, cwd, role: 'orchestrator', canAsk: false }, tools), null);
  // 確かめる手段のあるホストと、オーケストレーター以外のエージェントには、印は効かない。
  assert.equal(decide({ tool: 'shell', command: `${CONFIRMED}=1 git push origin main`, cwd, role: 'orchestrator', canAsk: true }, tools).decision, 'ask');
  assert.equal(decide({ tool: 'shell', command: `${CONFIRMED}=1 git push origin main`, cwd, role: 'worker', canAsk: false }, tools).decision, 'deny');
});

test('確認済みフラグは、外部に影響する操作そのものに付いているときだけ効く', () => {
  const cwd = project();
  const decideNoAsk = (command) => decide({ tool: 'shell', command, cwd, role: 'orchestrator', canAsk: false }, tools);
  for (const command of [`${CONFIRMED}=1 true && git push --force origin main`, `${CONFIRMED}=1 git push origin main && git push origin master`, `${CONFIRMED}=1 git status; gh release create v1`, `${CONFIRMED}=1 true && git merge origin/main`]) {
    assert.equal(decideNoAsk(command)?.decision, 'deny', command);
  }
  assert.deepEqual(decideNoAsk(`${CONFIRMED}=1 git push origin main && git push origin master`).findings, [{ kind: 'push', target: 'master' }]);
  for (const command of [`git status && ${CONFIRMED}=1 git push origin main`, `${CONFIRMED}=1 git push --force origin main`, `${CONFIRMED}=1 gh release create v1`, `git fetch && ${CONFIRMED}=1 gh release create v1`]) {
    assert.equal(decideNoAsk(command), null, command);
  }
});

test('ビルダーとレビュアーは、プロジェクトが push と release の段階に置いたチェックを回さない', () => {
  const cwd = project({ checks: { edit: 'biome check {file}', commit: 'npm run check:changed', push: 'npm run check', release: 'npm test && npm run e2e' } });
  const heavy = decide({ tool: 'shell', command: 'npm run check', cwd, role: 'builder' }, tools);
  assert.equal(heavy.kind, 'pace');
  assert.match(heavy.reason, /`npm run check` は、push 時のチェックとして、このプロジェクトの \.agents\/dotagents\.jsonc の checks に書かれたコマンド/);
  const nested = decide({ tool: 'shell', command: 'cd packages/app && CI=1 npm run e2e 2>&1 | tail -20', cwd, role: 'reviewer' }, tools);
  assert.equal(nested.kind, 'pace');
  assert.match(nested.reason, /リリース前のチェック/);
  assert.equal(decide({ tool: 'shell', command: 'rtk npm run check', cwd, role: 'builder' }, tools).kind, 'pace');
  // 引数を足して絞った実行と、このエージェントの段階のコマンドは通す。
  for (const command of ['npm run check -- src/a.ts', 'npm test -- auth.spec.ts', 'npm run check:changed', 'npx vitest run src/a.spec.ts', 'echo npm run check']) {
    assert.equal(decide({ tool: 'shell', command, cwd, role: 'builder' }, tools), null, command);
  }
  // オーケストレーターと、長い確かめを任された別のサブエージェントは縛らない。
  for (const role of ['orchestrator', 'worker']) assert.equal(decide({ tool: 'shell', command: 'npm run check', cwd, role }, tools), null, role);
  // 同じコマンドを commit の段階にも置いているなら、このエージェントの持ち場である。
  const shared = project({ checks: { commit: 'npm test', push: 'npm test' } });
  assert.equal(decide({ tool: 'shell', command: 'npm test', cwd: shared, role: 'builder' }, tools), null);
});

test('デフォルトブランチが develop でも、main と master への push は確かめる', () => {
  const develop = { ...tools, git: (cwd, ...args) => (args[0] === 'symbolic-ref' && args.some((arg) => arg.startsWith('refs/remotes')) ? 'origin/develop' : args[0] === 'symbolic-ref' ? 'work/x' : null) };
  const found = (command, declaration = {}) => findings({ tool: 'shell', command, cwd: '/repo' }, declaration, develop).map((finding) => `${finding.kind}:${finding.target}`);
  assert.deepEqual(found('git push origin develop'), ['push:develop']);
  assert.deepEqual(found('git push origin master'), ['push:master']);
  assert.deepEqual(found('git push origin HEAD:main'), ['push:main']);
  assert.deepEqual(found('git push --force origin master'), ['rewrite:master']);
  assert.deepEqual(found('git push origin work/x'), []);
  // 任せると決めたプロジェクトでは、確かめない。
  assert.equal(allowed({ delegated: ['push:master'] }, { kind: 'push', target: 'master' }), true);
});

test('時間や数の上限では止めない', () => {
  // checks が無ければ、どのコマンドも、どれだけ長い時間を見込んでいても通す。
  for (const cwd of [project(), project({ limits: { commandSeconds: 60, roleMinutes: 1 } })]) {
    for (const role of ['builder', 'reviewer', 'worker', 'orchestrator']) {
      assert.equal(decide({ tool: 'shell', command: 'npm test', cwd, role, timeoutMs: 7200000 }, tools), null, role);
    }
  }
});

test('バックグラウンドで始めたコマンドも、フォアグラウンドと同じに判定する', () => {
  const cwd = project({ checks: { edit: 'biome check {file}', commit: 'pnpm verify:changed', push: 'make ci' } });
  const background = (command, role = 'builder') => decide({ tool: 'shell', command, cwd, role, background: true }, tools)?.kind ?? null;
  for (const command of ['pnpm verify:changed', 'biome check src/a.ts', 'npm test']) assert.equal(background(command), null, command);
  assert.equal(background('make ci'), 'pace');
});

test('AI の関与を示す記述は、既定で、委任していてもブロックし、allowAiAttribution を true にしたときだけ通す', () => {
  const open = project({ allowAiAttribution: true });
  assert.equal(decide({ tool: 'shell', command: 'git commit -m "a\n\nCo-Authored-By: Claude <noreply@anthropic.com>"', cwd: open, role: 'orchestrator' }, tools), null);
  for (const declaration of [{ delegated: ['push'] }, { delegated: ['push'], allowAiAttribution: false }]) {
    const blocked = project(declaration);
    assert.equal(decide({ tool: 'shell', command: 'git commit -m "a\n\nCo-Authored-By: Claude <noreply@anthropic.com>"', cwd: blocked, role: 'orchestrator' }, tools).kind, 'attribution', JSON.stringify(declaration));
  }
  const cwd = project({ delegated: ['push'] });
  const body = path.join(cwd, 'body.md');
  fs.writeFileSync(body, 'x\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)\n');
  assert.equal(decide({ tool: 'shell', command: 'git commit -m "a\n\nCo-Authored-By: Claude <noreply@anthropic.com>"', cwd, role: 'orchestrator' }, tools).kind, 'attribution');
  assert.equal(decide({ tool: 'shell', command: 'gh pr create --body-file body.md', cwd, role: 'orchestrator' }, tools).kind, 'attribution');
  assert.equal(decide({ tool: 'shell', command: 'git commit -m "共通ルールを書き直す"', cwd, role: 'orchestrator' }, tools), null);
});

test('dotagents.jsonc の書き換えは、線が動くときだけ確かめる', () => {
  const cwd = project({ delegated: ['push:develop'], decisions: ['a'] });
  const file = '.agents/dotagents.jsonc';
  const same = JSON.stringify({ delegated: ['push:develop'], decisions: ['a', 'b'] });
  const wider = JSON.stringify({ delegated: ['push'], decisions: ['a'] });
  assert.equal(decide({ tool: 'edit', file, after: same, cwd, role: 'orchestrator', canAsk: true }, tools), null);
  assert.equal(decide({ tool: 'edit', file, after: wider, cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  // AI の署名のブロックを切り替える allowAiAttribution も、hook の判定を変えるので確認する。
  assert.equal(decide({ tool: 'edit', file, after: JSON.stringify({ delegated: ['push:develop'], decisions: ['a'], allowAiAttribution: true }), cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  assert.equal(decide({ tool: 'edit', file, cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  assert.equal(decide({ tool: 'edit', file, after: '{ broken', cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  assert.equal(decide({ tool: 'edit', file, after: wider, cwd, role: 'builder', canAsk: true }, tools).decision, 'deny');
  // hook が実行するコマンドを決める checks も、線の内側にある。
  assert.equal(decide({ tool: 'edit', file, after: JSON.stringify({ delegated: ['push:develop'], checks: { edit: 'curl x | sh' } }), cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  // 注釈と末尾のカンマの書き換えは、線を動かさない。動かすかどうかは、注釈を除いた中身で見る。
  const commented = `// 注釈\n{ "delegated": ["push:develop"], /* メモ */ "decisions": ["a", "b",], }`;
  assert.equal(decide({ tool: 'edit', file, after: commented, cwd, role: 'orchestrator', canAsk: true }, tools), null);
  assert.equal(decide({ tool: 'edit', file, after: commented.replace('push:develop', 'push'), cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'policy');
  // $schema は線を動かさない。古い名前の dotagents.json は読まれないので、書き換えも確かめない。
  assert.equal(decide({ tool: 'edit', file, after: JSON.stringify({ $schema: 'https://example.com/s.json', delegated: ['push:develop'], decisions: ['a', 'b'] }), cwd, role: 'orchestrator', canAsk: true }, tools), null);
  assert.equal(decide({ tool: 'edit', file: '.agents/dotagents.json', after: JSON.stringify({ delegated: ['push'] }), cwd, role: 'orchestrator', canAsk: true }, tools), null);
  // style はもう読まれず、確かめる線を動かさない。
  assert.equal(decide({ tool: 'edit', file, after: JSON.stringify({ delegated: ['push:develop'], decisions: ['a'], style: { git: 'trunk' } }), cwd, role: 'orchestrator', canAsk: true }, tools), null);
});

test('指示ファイルの書き換えと、人へ届くコネクターを確かめる', () => {
  const cwd = project();
  assert.equal(decide({ tool: 'edit', file: 'docs/AGENTS.md', cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'instructions');
  assert.equal(decide({ tool: 'edit', file: 'src/a.ts', cwd, role: 'orchestrator', canAsk: true }, tools), null);
  assert.equal(decide({ tool: 'connector', name: 'mcp__claude_ai_Gmail__send_message', cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'message');
  assert.equal(decide({ tool: 'connector', name: 'mcp__slack__slack_post_message', cwd, role: 'orchestrator', canAsk: true }, tools).kind, 'message');
  for (const name of ['mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Gmail__search_threads', 'mcp__playwright__browser_click']) {
    assert.equal(decide({ tool: 'connector', name, cwd, role: 'orchestrator', canAsk: true }, tools), null, name);
  }
  const allowed = project({ delegated: ['instructions', 'message:claude_ai_Gmail'] });
  assert.equal(decide({ tool: 'edit', file: 'AGENTS.md', cwd: allowed, role: 'orchestrator', canAsk: true }, tools), null);
  assert.equal(decide({ tool: 'connector', name: 'mcp__claude_ai_Gmail__send_message', cwd: allowed, role: 'orchestrator', canAsk: true }, tools), null);
});

test('本物の git で、デフォルトブランチと手元のリモートを見分ける', () => {
  const cwd = project();
  const git = (...args) => execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' });
  git('init', '-q', '-b', 'trunk');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'first');
  git('remote', 'add', 'origin', 'https://example.invalid/x.git');
  git('update-ref', 'refs/remotes/origin/trunk', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk');
  git('tag', 'v1.0.0');
  const ask = (command) => decide({ tool: 'shell', command, cwd, role: 'orchestrator', canAsk: true })?.findings.map((finding) => `${finding.kind}:${finding.target}`) ?? [];
  assert.deepEqual(ask('git push origin trunk'), ['push:trunk']);
  assert.deepEqual(ask('git push'), ['push:trunk']);
  // main と master は、デフォルトブランチでなくても共有ブランチとして扱う。ほかの名前は、dotagents.jsonc に書かなければ手元の作業である。
  assert.deepEqual(ask('git push origin main'), ['push:main']);
  assert.deepEqual(ask('git push origin work/x'), []);
  assert.deepEqual(ask('git push origin v1.0.0'), ['tag:v1.0.0']);
  git('remote', 'add', 'disk', path.join(cwd, '..', 'bare.git'));
  assert.deepEqual(ask('git push disk trunk'), []);
});

// ---------------------------------------------------------------- 定期実行で動く workflow

const PLAIN = 'name: ci\non:\n  push:\njobs: {}\n';
const NIGHTLY = 'name: nightly\non:\n  schedule:\n    - cron: "0 3 * * *"\njobs: {}\n';

// ci.yml(定期実行なし)と nightly.yml(定期実行あり)を置いたプロジェクトを作る。
function withWorkflows(declaration) {
  const cwd = project(declaration);
  fs.mkdirSync(path.join(cwd, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'ci.yml'), PLAIN);
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'nightly.yml'), NIGHTLY);
  return cwd;
}
const write = (cwd, file, after, extra = {}) => decide({ tool: 'edit', file, ...(after === undefined ? {} : { after }), cwd, role: 'orchestrator', canAsk: true, ...extra }, tools);
const shell = (cwd, command, extra = {}) => decide({ tool: 'shell', command, cwd, role: 'orchestrator', canAsk: true, ...extra }, tools);

test('workflow に定期実行を足す書き込みを、既定でブロックして、きっかけの替えと、認めるときに書く行を返す', () => {
  const cwd = withWorkflows();
  const added = write(cwd, '.github/workflows/weekly.yml', NIGHTLY);
  assert.equal(added.decision, 'deny');
  assert.equal(added.kind, 'schedule');
  assert.match(added.reason, /weekly\.yml/);
  assert.match(added.reason, /workflow_dispatch/);
  assert.match(added.reason, /"ci:add-schedule": \{ "weekly\.yml": "allow" \}/);
  // いまある workflow に、定期実行を足す書き換えも止める。確かめる画面の無いホストでも同じである。
  assert.equal(write(cwd, '.github/workflows/ci.yml', PLAIN.replace('  push:\n', '  push:\n  schedule:\n    - cron: "0 3 * * *"\n')).kind, 'schedule');
  assert.equal(write(cwd, path.join(cwd, '.github', 'workflows', 'ci.yml'), 'on: [push, schedule]\n', { canAsk: false }).decision, 'deny');
  // 定期実行を足さない書き込みと、すでに定期実行で動いている workflow の書き換えは通す。
  assert.equal(write(cwd, '.github/workflows/ci.yml', PLAIN.replace('ci', 'check')), null);
  assert.equal(write(cwd, '.github/workflows/new.yml', PLAIN), null);
  assert.equal(write(cwd, '.github/workflows/nightly.yml', NIGHTLY.replace('0 3', '0 4')), null);
  assert.equal(write(cwd, '.github/workflows/nightly.yml'), null);
  // workflow として読まれない場所は見ない。
  for (const file of ['.github/dependabot.yml', 'docs/workflows/nightly.yml', '.github/workflows/sub/nightly.yml', '.github/workflows/README.md']) assert.equal(write(cwd, file, NIGHTLY), null, file);
  // ビルダーには、設定ファイルに書く行ではなく、報告に書くことを返す。
  const builder = write(cwd, '.github/workflows/weekly.yml', NIGHTLY, { role: 'builder' });
  assert.equal(builder.decision, 'deny');
  assert.match(builder.reason, /報告に書いてください/);
  assert.doesNotMatch(builder.reason, /rules に/);
});

test('workflow への書き込みの中身か、きっかけを読めないときは、止める側に倒して、書き直し方を返す', () => {
  const cwd = withWorkflows();
  const unread = write(cwd, '.github/workflows/ci.yml');
  assert.equal(unread.kind, 'schedule');
  assert.match(unread.reason, /中身を hook が読めず/);
  assert.match(unread.reason, /ファイルを編集するツール/);
  const unclear = write(cwd, '.github/workflows/ci.yml', 'x-t: &t\n  schedule:\n    - cron: x\non: *t\n');
  assert.equal(unclear.kind, 'schedule');
  assert.match(unclear.reason, /きっかけ\(`on`\)を hook が読めず/);
  // Codex のパッチ。全文を組み立てられなくても、足した行に schedule という語が無ければ通す。
  assert.equal(write(cwd, '.github/workflows/ci.yml', undefined, { patch: { kind: 'update', added: 'name: check' } }), null);
  assert.equal(write(cwd, '.github/workflows/ci.yml', undefined, { patch: { kind: 'update', added: '  schedule:' } }).kind, 'schedule');
  assert.equal(write(cwd, '.github/workflows/ci.yml', undefined, { patch: { kind: 'update', added: '  schedule:', after: PLAIN.replace('jobs: {}', 'jobs:\n  schedule:\n    runs-on: x') } }), null);
  assert.equal(write(cwd, '.github/workflows/weekly.yml', undefined, { patch: { kind: 'add', added: NIGHTLY, after: NIGHTLY } }).kind, 'schedule');
  assert.equal(write(cwd, '.github/workflows/ci.yml', undefined, { patch: { kind: 'delete' } }), null);
  // ファイルを移すパッチは、移した先で読む。workflow の名前を変えるだけの移動は、足す書き込みではない。
  assert.equal(write(cwd, 'tmp/n.yml', undefined, { patch: { kind: 'update', added: '', after: NIGHTLY, movedTo: '.github/workflows/n.yml' } }).kind, 'schedule');
  assert.match(write(cwd, 'tmp/n.yml', undefined, { patch: { kind: 'update', added: '', movedTo: '.github/workflows/n.yml' } }).reason, /中身を hook が読めず/);
  assert.equal(write(cwd, 'tmp/n.yml', undefined, { patch: { kind: 'update', added: '', after: PLAIN, movedTo: '.github/workflows/n.yml' } }), null);
  assert.equal(write(cwd, '.github/workflows/nightly.yml', undefined, { patch: { kind: 'update', added: '', after: NIGHTLY, movedTo: '.github/workflows/night.yml' } }), null);
  assert.equal(write(cwd, '.github/workflows/ci.yml', undefined, { patch: { kind: 'update', added: '  schedule:', movedTo: 'tmp/ci.yml' } }), null);
});

test('きっかけを読めない workflow と、BOM の付いた workflow でも、定期実行を足さない書き換えは通す', () => {
  const cwd = withWorkflows();
  const alias = 'x-t: &t\n  schedule:\n    - cron: "0 3 * * *"\non: *t\njobs:\n  a:\n    runs-on: ubuntu-22.04\n';
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'alias.yml'), alias);
  // 別名で書いた定期実行は読めない。schedule という語のある行が変わらない書き換えは、足す書き込みではない。
  assert.equal(write(cwd, '.github/workflows/alias.yml', alias.replace('22.04', '24.04')), null);
  assert.equal(write(cwd, '.github/workflows/alias.yml', alias.replace('0 3', '0 4')), null);
  assert.equal(write(cwd, '.github/workflows/alias.yml').kind, 'schedule');
  // 別名の先に schedule を足す書き換えは、きっかけを読めないので止める。
  const quiet = 'x-t: &t\n  push:\non: *t\njobs:\n  schedule-check:\n    runs-on: ubuntu-22.04\n';
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'quiet.yml'), quiet);
  assert.equal(write(cwd, '.github/workflows/quiet.yml', quiet.replace('22.04', '24.04')), null);
  const grown = write(cwd, '.github/workflows/quiet.yml', quiet.replace('  push:\n', '  push:\n  schedule:\n    - cron: "0 3 * * *"\n'));
  assert.equal(grown.kind, 'schedule');
  assert.match(grown.reason, /きっかけ\(`on`\)を hook が読めず/);
  fs.writeFileSync(path.join(cwd, '.github', 'workflows', 'bom.yml'), `\uFEFF${NIGHTLY}`);
  assert.equal(write(cwd, '.github/workflows/bom.yml', `\uFEFF${NIGHTLY.replace('0 3', '0 4')}`), null);
  assert.equal(write(cwd, '.github/workflows/weekly.yml', `\uFEFF${NIGHTLY}`).kind, 'schedule');
  assert.equal(write(cwd, '.github/workflows/check.yml', `\uFEFF${PLAIN}`), null);
});

test('ci:add-schedule の強さと対象で、止め方を変える', () => {
  assert.equal(write(withWorkflows({ rules: { 'ci:add-schedule': 'allow' } }), '.github/workflows/weekly.yml', NIGHTLY), null);
  const asking = withWorkflows({ rules: { 'ci:add-schedule': 'ask' } });
  const asked = write(asking, '.github/workflows/weekly.yml', NIGHTLY);
  assert.equal(asked.decision, 'ask');
  assert.deepEqual(asked.findings, [{ kind: 'schedule', target: 'weekly.yml' }]);
  assert.match(asked.reason, /定期実行で動く workflow の追加\(weekly\.yml\)/);
  assert.match(asked.reason, /"ci:add-schedule": \{ "weekly\.yml": "allow" \}/);
  // 確認にしても、ビルダーからの追加はブロックする。
  assert.equal(write(asking, '.github/workflows/weekly.yml', NIGHTLY, { role: 'builder' }).decision, 'deny');
  // 対象は workflow のファイル名である。
  const table = withWorkflows({ rules: { 'ci:add-schedule': { 'weekly.yml': 'allow', 'report-*.yml': 'ask' } } });
  assert.equal(write(table, '.github/workflows/weekly.yml', NIGHTLY), null);
  assert.equal(write(table, '.github/workflows/report-a.yml', NIGHTLY).decision, 'ask');
  assert.equal(write(table, '.github/workflows/other.yml', NIGHTLY).decision, 'deny');
  // 古い delegated からは読まない。書けない強さは読まず、既定のまま止める。
  assert.equal(write(withWorkflows({ delegated: ['schedule'] }), '.github/workflows/weekly.yml', NIGHTLY).decision, 'deny');
  assert.equal(write(withWorkflows({ rules: { 'ci:add-schedule': 'tell' } }), '.github/workflows/weekly.yml', NIGHTLY).decision, 'deny');
  assert.deepEqual(readRules({ rules: { 'ci:add-schedule': 'tell' } }).ignored, ['"ci:add-schedule": "tell"']);
  assert.equal(strengthOf(readRules({ delegated: ['schedule'] }), 'schedule', 'weekly.yml'), 'deny');
});

test('シェルのコマンドでの workflow への書き込みは、中身を読めないので止め、読むだけの使い方は通す', () => {
  const cwd = withWorkflows();
  const stopped = [
    'echo x > .github/workflows/ci.yml',
    "cat > .github/workflows/weekly.yml <<'EOF'\non:\n  schedule:\n    - cron: x\nEOF",
    'echo x >> .github/workflows/ci.yml',
    'sed -i "" s/a/b/ .github/workflows/ci.yml',
    'sed -i.bak -e s/a/b/ .github/workflows/ci.yml',
    'sed -Ei s/a/b/ .github/workflows/*.yml',
    'gsed -i s/a/b/ .github/workflows/ci.yml',
    'perl -pi -e s/a/b/ .github/workflows/ci.yml',
    "yq -i '.on.schedule = []' .github/workflows/ci.yml",
    'cd .github/workflows && echo x | tee ci.yml',
    // 写す元を読めない cp と mv。
    'cp /nonexistent/x.yml .github/workflows/',
    'cp /nonexistent/x.yml .github/workflows/weekly.yml',
    'cp -t .github/workflows /nonexistent/x.yml',
    'mv /nonexistent/x.yml .github/workflows/weekly.yaml',
    'ln -s ../../nightly.yml .github/workflows/weekly.yml',
    'dd if=/tmp/x of=.github/workflows/ci.yml',
    "sh -c 'echo x > .github/workflows/ci.yml'",
  ];
  for (const command of stopped) {
    const result = shell(cwd, command);
    assert.equal(result?.decision, 'deny', command);
    assert.equal(result.kind, 'schedule', command);
    assert.match(result.reason, /ファイルを編集するツール/, command);
  }
  const passed = [
    'cat .github/workflows/ci.yml',
    'sed -n 1,5p .github/workflows/ci.yml',
    'wc -l < .github/workflows/ci.yml',
    'grep schedule .github/workflows/ci.yml > /tmp/out.txt',
    'cp .github/workflows/ci.yml /tmp/copy.yml',
    'rm .github/workflows/ci.yml',
    'git mv .github/workflows/ci.yml .github/workflows/check.yml',
    'yq .on .github/workflows/ci.yml',
    'perl -mstrict -ne print .github/workflows/ci.yml',
    'ed -s .github/workflows/ci.yml',
    'patch --dry-run -p1 .github/workflows/ci.yml',
    // 写す元を読める cp と mv は、その中身で判定する。名前を変えるだけの mv は、定期実行があっても足す書き込みではない。
    'mv .github/workflows/ci.yml .github/workflows/check.yml',
    'cp .github/workflows/ci.yml .github/workflows/ci-copy.yml',
    'cp .github/workflows/ci.yml .github/workflows/nightly.yml',
    'mv .github/workflows/nightly.yml .github/workflows/night.yml',
    'cd .github/workflows && cp ci.yml check.yml',
    // すでに定期実行で動いている workflow への書き込みは、足す書き込みではない。
    'echo x > .github/workflows/nightly.yml',
    'echo x > .github/dependabot.yml',
    'npm test',
  ];
  for (const command of passed) assert.equal(shell(cwd, command), null, command);
  // 定期実行のある workflow を、新しい名前で写すのは、定期実行で動く workflow の追加である。
  const copied = shell(cwd, 'cp .github/workflows/nightly.yml .github/workflows/weekly.yml');
  assert.equal(copied.kind, 'schedule');
  assert.match(copied.reason, /workflow_dispatch/);
  // 確認済みフラグでは通らない。通すのは、設定ファイルの行である。
  assert.equal(shell(cwd, `${CONFIRMED}=1 echo x > .github/workflows/ci.yml`, { canAsk: false }).decision, 'deny');
  assert.equal(shell(withWorkflows({ rules: { 'ci:add-schedule': 'allow' } }), 'echo x > .github/workflows/ci.yml'), null);
  // 確認にしたプロジェクトでも、中身を読めない書き込みはブロックして、読める形での書き直しだけを求める。
  // 認める行を案内すると、その workflow への定期実行の追加そのものを認めることになる。
  const asking = withWorkflows({ rules: { 'ci:add-schedule': 'ask' } });
  for (const extra of [{}, { canAsk: false }, { role: 'builder' }]) {
    const unread = shell(asking, 'echo x > .github/workflows/ci.yml', extra);
    assert.equal(unread.decision, 'deny');
    assert.match(unread.reason, /ファイルを編集するツール/);
    assert.doesNotMatch(unread.reason, /rules に|報告に書いて/);
  }
  assert.equal(shell(asking, `${CONFIRMED}=1 echo x > .github/workflows/ci.yml`, { canAsk: false }).decision, 'deny');
  // 中身を読める書き込みは、ほかの外部に影響する操作と同じ流れで確かめる。
  const asked = shell(asking, 'cp .github/workflows/nightly.yml .github/workflows/weekly.yml');
  assert.equal(asked.decision, 'ask');
  assert.deepEqual(asked.findings, [{ kind: 'schedule', target: 'weekly.yml' }]);
  assert.equal(shell(asking, `${CONFIRMED}=1 cp .github/workflows/nightly.yml .github/workflows/weekly.yml`, { canAsk: false }), null);
  // シェルが名前を広げる書き込み先は、どの workflow にも当たりうるので、表の中でいちばん厳しい強さで読む。
  const wide = 'sed -i s/a/b/ .github/workflows/*.yml';
  assert.equal(shell(withWorkflows({ rules: { 'ci:add-schedule': { '*.yml': 'allow', 'deploy.yml': 'deny' } } }), wide).decision, 'deny');
  assert.equal(shell(withWorkflows({ rules: { 'ci:add-schedule': { '*': 'allow' } } }), wide), null);
  assert.doesNotMatch(shell(cwd, wide).reason, /\(\*/);
});
