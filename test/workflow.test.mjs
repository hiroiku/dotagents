import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isWorkflow, isWorkflowDir, scheduled, scheduleMentions } from '../plugin/src/workflow.mjs';

test('workflow のファイルと、その置き場を見分ける', () => {
  for (const file of ['.github/workflows/ci.yml', '/repo/.github/workflows/nightly.yaml', 'packages/a/.github/workflows/x.yml', '.github/workflows/*.yml']) assert.equal(isWorkflow(file), true, file);
  for (const file of ['.github/dependabot.yml', '.github/workflows/sub/ci.yml', '.github/workflows/README.md', 'docs/workflows/ci.yml', 'github/workflows/ci.yml', '.github/workflows']) assert.equal(isWorkflow(file), false, file);
  for (const file of ['.github/workflows', '/repo/.github/workflows/']) assert.equal(isWorkflowDir(file), true, file);
  for (const file of ['.github', '.github/workflows/ci.yml', 'workflows']) assert.equal(isWorkflowDir(file), false, file);
});

test('on の直下にある schedule を、書き方ごとに読む', () => {
  const texts = [
    "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs: {}\n",
    'name: ci\non:\n  push:\n    branches: [main]\n  schedule:\n    - cron: "0 0 * * *"\njobs: {}\n',
    '"on":\n  schedule:\n  - cron: x\n',
    "'on':\n  'schedule':\n    - cron: x\n",
    'on: [push, schedule]\n',
    "on: { schedule: [{ cron: '0 0 * * *' }], push: {} }\n",
    "on: {\n  push: {},\n  \"schedule\": [{ cron: '0 0 * * *' }]\n}\njobs: {}\n",
    'on:\n  - push\n  - schedule\n',
    'on: schedule\n',
    "on: # きっかけ\n  schedule: # 毎晩\n    - cron: '0 3 * * *' # 3 時\n",
    "---\nname: x\r\non:\r\n  schedule:\r\n    - cron: '0 3 * * *'\r\n",
    // 先頭の BOM は、字下げとして数えない。
    "\uFEFFname: x\non:\n  schedule:\n    - cron: '0 3 * * *'\n",
    // on を 2 回書いた workflow は、どちらかにあれば、定期実行があるものとして読む。
    'on: push\non:\n  schedule:\n    - cron: x\n',
  ];
  for (const text of texts) assert.equal(scheduled(text), true, text);
});

test('きっかけではない schedule という語は、定期実行として読まない', () => {
  const texts = [
    '',
    'name: ci\non:\n  push:\n  pull_request:\njobs: {}\n',
    'on:\n  push:\njobs:\n  schedule:\n    runs-on: ubuntu-latest\n',
    'on:\n  workflow_dispatch:\n    inputs:\n      schedule:\n        description: x\n',
    'on: push\nenv:\n  SCHEDULE: schedule\n',
    'on: { workflow_dispatch: { inputs: { schedule: { type: string } } } }\n',
    'on: [push, pull_request]\njobs:\n  a:\n    steps:\n      - name: schedule cleanup\n',
    "# schedule:\n#   - cron: '0 0 * * *'\non: push\n",
    'on:\n  push:\n  # schedule:\n  #   - cron: x\n',
    'name: "a # schedule"\non: push\n',
    'on:\n  workflow_run:\n    workflows: [schedule]\n',
    '\uFEFFname: x\non:\n  push:\njobs:\n  schedule:\n    runs-on: x\n',
  ];
  for (const text of texts) assert.equal(scheduled(text), false, text);
});

test('schedule という語があるのに on を読めない形は、分からないものとして返す', () => {
  const texts = [
    'x-triggers: &triggers\n  schedule:\n    - cron: x\non: *triggers\n',
    'x-base: &base\n  schedule:\n    - cron: x\non:\n  <<: *base\n  push:\n',
    "{ on: { schedule: [{ cron: 'x' }] }, jobs: {} }\n",
    'jobs:\n  schedule:\n    runs-on: x\n',
    'on: [push,\n  schedule\n',
    'on:\n  ? schedule\n  : x\n',
  ];
  for (const text of texts) assert.equal(scheduled(text), null, text);
});

test('schedule という語のある行を、注釈を外して取り出す', () => {
  assert.equal(scheduleMentions('on: *t\nx:\n  schedule: # 毎晩\n    - cron: x\n# schedule\njobs: {}\n'), 'schedule:');
  assert.equal(scheduleMentions('on: push\n'), '');
});
