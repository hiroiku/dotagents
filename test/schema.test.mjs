import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SCHEMA_REF } from '../cli/project.mjs';
import { CHECK_STAGES, KEYS } from '../plugin/src/declaration.mjs';
import { parseJsonc } from '../plugin/src/jsonc.mjs';
import { DELEGABLE, RULES } from '../plugin/src/rules.mjs';
import { PLACED_DIR } from '../plugin/src/root.mjs';

const read = (path) => fs.readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
const schema = JSON.parse(read('plugin/schema/dotagents.schema.json'));
const URL_OF_SCHEMA = 'https://raw.githubusercontent.com/hiroiku/dotagents/master/plugin/schema/dotagents.schema.json';

// 依存なしで確かめられる範囲の JSON Schema。この schema が使う語だけを読み、知らない語があれば落とす。
const KEYWORDS = new Set(['$schema', '$id', 'title', 'description', 'type', 'properties', 'additionalProperties', 'items', 'pattern', 'examples', 'deprecated', 'anyOf', 'enum', 'propertyNames']);
function walk(node, where, visit) {
  assert.equal(typeof node, 'object', where);
  for (const key of Object.keys(node)) assert.ok(KEYWORDS.has(key), `${where}: 知らない語 ${key}`);
  visit(node, where);
  for (const [name, child] of Object.entries(node.properties ?? {})) walk(child, `${where}.${name}`, visit);
  if (node.items) walk(node.items, `${where}[]`, visit);
  if (typeof node.additionalProperties === 'object') walk(node.additionalProperties, `${where}.*`, visit);
  (node.anyOf ?? []).forEach((child, index) => walk(child, `${where}|${index}`, visit));
}

function errors(node, value, where = '$') {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (node.anyOf) return node.anyOf.some((child) => errors(child, value, where).length === 0) ? [] : [`${where}: どの形にも合わない`];
  if (node.type && node.type !== type) return [`${where}: ${node.type} が要る`];
  if (node.enum && !node.enum.includes(value)) return [`${where}: 書ける値ではない`];
  const out = [];
  if (node.pattern && typeof value === 'string' && !new RegExp(node.pattern).test(value)) out.push(`${where}: 形が違う`);
  if (type === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (node.propertyNames?.minLength > key.length) out.push(`${where}.${key}: 名前が短い`);
      if (node.properties?.[key]) out.push(...errors(node.properties[key], child, `${where}.${key}`));
      else if (node.additionalProperties === false) out.push(`${where}.${key}: 知らない項目`);
      else if (typeof node.additionalProperties === 'object') out.push(...errors(node.additionalProperties, child, `${where}.${key}`));
    }
  }
  if (type === 'array' && node.items) value.forEach((item, index) => out.push(...errors(node.items, item, `${where}[${index}]`)));
  return out;
}

test('schema は JSON Schema として読める形で、項目に日本語の説明が付く', () => {
  assert.equal(schema.$schema, 'http://json-schema.org/draft-07/schema#');
  assert.equal(schema.$id, URL_OF_SCHEMA);
  let described = 0;
  walk(schema, '$', (node, where) => {
    if (node.type !== undefined) assert.ok(['object', 'array', 'string', 'boolean'].includes(node.type), `${where}: type`);
    if (node.enum !== undefined) assert.equal(node.type, 'string', `${where}: enum`);
    if (node.pattern !== undefined) assert.doesNotThrow(() => new RegExp(node.pattern), `${where}: pattern`);
    if (node.properties) assert.equal(node.type, 'object', where);
    if (node.items) assert.equal(node.type, 'array', where);
    if (where !== '$') {
      assert.match(node.description ?? '', /[ぁ-ん]/, `${where}: 日本語の説明`);
      described += 1;
    }
  });
  assert.ok(described >= KEYS.length);
});

test('schema の項目は、ハーネスが読む項目と一致する', () => {
  assert.deepEqual(Object.keys(schema.properties).sort(), [...KEYS].sort());
  assert.deepEqual(Object.keys(schema.properties.checks.properties).sort(), [...CHECK_STAGES].sort());
  // 知らない項目は、書き間違いとして示す。もう読まれない style と outward も、ここで示される。
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties.checks.additionalProperties, false);
});

// decisions は 9.1.0 で非推奨にした(10.0.0 で読まなくなる)。非推奨なのは decisions だけで、読む項目は変えない。
test('schema は、decisions だけを非推奨と示し、AGENTS.md か ARCHITECTURE.md へ移すことを書く', () => {
  assert.equal(schema.properties.decisions.deprecated, true);
  assert.match(schema.properties.decisions.description, /AGENTS\.md/);
  assert.match(schema.properties.decisions.description, /ARCHITECTURE\.md/);
  assert.match(schema.properties.decisions.description, /10\.0\.0/);
  for (const [name, node] of Object.entries(schema.properties)) if (name !== 'decisions') assert.equal(node.deprecated, undefined, name);
  assert.deepEqual(errors(schema, { decisions: ['a'] }), []);
});

// 決まりの名前と、決まりごとに書ける強さは、rules.mjs の RULES が正である。schema が同じものを示すことを守る。
test('schema の rules は、ハーネスが読む決まりと、決まりごとに書ける強さと一致する', () => {
  const rules = schema.properties.rules;
  assert.equal(rules.additionalProperties, false);
  assert.deepEqual(Object.keys(rules.properties).sort(), Object.keys(RULES).sort());
  for (const [name, rule] of Object.entries(RULES)) {
    const node = rules.properties[name];
    assert.match(name, /^[a-z]+:[a-z-]+$/, name);
    if (rule.targets === false) {
      assert.deepEqual(node.enum, rule.strengths, name);
      continue;
    }
    const [whole, table] = node.anyOf;
    assert.deepEqual(whole.enum, rule.strengths, name);
    if (Array.isArray(rule.targets)) {
      assert.deepEqual(Object.keys(table.properties).sort(), [...rule.targets].sort(), name);
      assert.equal(table.additionalProperties, false, name);
      for (const target of rule.targets) assert.deepEqual(table.properties[target].enum, rule.strengths, name);
    } else {
      assert.deepEqual(table.additionalProperties.enum, rule.strengths, name);
      // 空の対象は、どの対象にも当たらないので、ハーネスは読まない。schema でも書けないようにする。
      assert.deepEqual(table.propertyNames, { minLength: 1 }, name);
    }
  }
  // 既定(先頭の強さ)は、確認かブロックである。読めない行を既定に倒しても、確認は外れない。
  for (const [name, rule] of Object.entries(RULES)) assert.ok(['ask', 'deny'].includes(rule.strengths[0]), name);
  // 線そのものを動かすか、保護を外す決まりは、弱められない。
  for (const name of ['git:rewrite', 'github:bypass-protection', 'agent:edit-rules']) assert.deepEqual(RULES[name].strengths, ['ask'], name);
});

test('schema が列挙する任せられる種類は、guard が任せられる種類と一致する', () => {
  const pattern = schema.properties.delegated.items.pattern;
  const listed = pattern.match(/^\^\(([^)]+)\)/)[1].split('|');
  assert.deepEqual([...listed].sort(), [...DELEGABLE].sort());
  for (const ok of ['push', 'push:develop', 'merge:main', 'release:v*', ...DELEGABLE]) assert.equal(new RegExp(pattern).test(ok), true, ok);
  for (const bad of ['rewrite', 'bypass', 'policy', 'pushes', 'push:', 'tag ', '', 'Push']) assert.equal(new RegExp(pattern).test(bad), false, bad);
});

// 例は標準の相対パス(sync が書く)で書き、個人の環境だけで使うときの URL は、README の 1 か所にだけ書く。
test('README の設定ファイルの例は、schema を通り、先頭に $schema の行がある', () => {
  for (const file of ['README.md', 'docs/README.ja.md']) {
    const examples = [...read(file).matchAll(/```jsonc\n([\s\S]*?)```/g)].map((match) => match[1]);
    assert.ok(examples.length > 0, file);
    for (const text of examples) {
      assert.deepEqual(errors(schema, parseJsonc(text)), [], `${file}\n${text}`);
      assert.ok(text.includes(`"$schema": "${SCHEMA_REF}"`), file);
    }
    assert.equal(read(file).split(URL_OF_SCHEMA).length - 1, 1, file);
  }
  // 相対パスは、設定ファイルから、置いた本体の schema を指す。
  assert.equal(path.posix.join('.agents', SCHEMA_REF), `${PLACED_DIR}/schema/dotagents.schema.json`);
});

test('schema は、正しい設定を通し、書き間違いを示す', () => {
  assert.deepEqual(errors(schema, {}), []);
  assert.deepEqual(errors(schema, { $schema: URL_OF_SCHEMA, protected: ['staging'], delegated: ['push:develop'], checks: { push: 'npm run check' }, allowAiAttribution: false, decisions: ['a'] }), []);
  assert.deepEqual(errors(schema, { rules: { 'git:push': { develop: 'allow', staging: 'ask' }, 'git:rewrite': { staging: 'ask' }, 'github:merge-pr': 'allow', 'github:run-workflow': { 'deploy.yml': 'allow' }, 'agent:credit-ai': 'allow', 'check:run-in-subagent': { push: 'deny' }, 'git:update-by-merge': 'deny' } }), []);
  for (const value of ['deny', 'ask', 'allow', { 'nightly.yml': 'allow', '*': 'deny' }]) assert.deepEqual(errors(schema, { rules: { 'ci:add-schedule': value } }), [], JSON.stringify(value));
  for (const value of ['tell', { 'nightly.yml': 'tell' }, { '': 'allow' }, ['nightly.yml']]) assert.ok(errors(schema, { rules: { 'ci:add-schedule': value } }).length > 0, JSON.stringify(value));
  // 古い delegated には、後から足した決まりを書けない。
  assert.ok(errors(schema, { delegated: ['schedule'] }).length > 0);
  // 知らない決まり、その決まりに書けない強さ、対象を書けない決まりへの表は、書き間違いとして示す。
  for (const rules of [{ 'git:psuh': 'ask' }, { push: 'allow' }, { 'git:push': 'deny' }, { 'git:push': 'tell' }, { 'git:push': { develop: 'deny' } }, { 'git:rewrite': 'allow' }, { 'git:rewrite': { staging: 'allow' } }, { 'github:bypass-protection': 'allow' }, { 'agent:edit-rules': 'allow' }, { 'agent:credit-ai': 'ask' }, { 'agent:credit-ai': { main: 'allow' } }, { 'git:update-by-merge': 'allow' }, { 'check:run-in-subagent': { commit: 'deny' } }, { 'check:run-in-subagent': 'allow' }, { 'git:push': ['develop'] }, { 'git:push': { '': 'allow' } }]) {
    assert.ok(errors(schema, { rules }).length > 0, JSON.stringify(rules));
  }
  assert.ok(errors(schema, { rules: ['git:push'] }).length > 0);
  for (const bad of [{ style: { git: 'trunk' } }, { outward: ['x'] }, { delegate: [] }, { protected: 'main' }, { delegated: ['rewrite'] }, { checks: { deploy: 'x' } }, { checks: { push: 1 } }, { allowAiAttribution: 'false' }, { decisions: [1] }]) {
    assert.ok(errors(schema, bad).length > 0, JSON.stringify(bad));
  }
});
