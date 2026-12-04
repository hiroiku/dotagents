// `.agents/dotagents.jsonc` の `rules`。決まりごとに、hook がどう当てるか(強さ)を書く。
//
//   "rules": {
//     "git:push": { "develop": "allow" },   決まり → 対象 → 強さ
//     "github:merge-pr": "allow"            文字列だけなら、対象を絞らない
//   }
//
// 決まりの名前は「接頭辞:しようとしたこと」にする。接頭辞は、使ったコマンドではなく、変わる先を表す(git は共有リポジトリーの
// 履歴、github は GitHub の上の物、ci は CI の構成)。共有ブランチの削除と tag の作成は、git と gh api の両方から見分けるので、コマンドの
// 名前を接頭辞にすると、見張っている範囲とずれる。
//
// 強さは、末端の値に書く。1 つの対象に、強さを 2 つ書けないようにするためである。
//   deny   hook がブロックして、理由をモデルへ返す
//   ask    hook が利用者に確認する
//   allow  決まりを当てない(任せる)
// 決まりごとに書ける強さは、下の RULES に限る。先頭が既定である。いまある動作だけを書けるようにしていて、線そのものを
// 動かすか、保護を外す決まり(共有ブランチの書き換え、ブランチ保護の迂回、この設定ファイルの書き換え)は、弱められない。
//
// 古い 3 つの項目(protected、delegated、allowAiAttribution)も読む。`rules` に同じ決まりがあれば、その決まりについては、
// delegated と allowAiAttribution を読まない(読めない行だったときも読まず、既定の強さにする)。protected に書いた名前は、
// `rules` があっても、共有ブランチに追加する。どちらも、両方に書いたときに、確認が外れない側に倒すためである。

import { list } from './declaration.mjs';

// kind は、判定の結果に入れる種類の名前。targets は、対象ごとの表を書けるか(配列なら、書ける対象の名前)。
export const RULES = {
  'git:push': { kind: 'push', label: '共有ブランチへの push', strengths: ['ask', 'allow'], targets: true },
  'git:rewrite': { kind: 'rewrite', label: '共有ブランチの書き換えか削除', strengths: ['ask'], targets: true },
  'git:push-tag': { kind: 'tag', label: 'tag の push', strengths: ['ask', 'allow'], targets: true },
  'git:update-by-merge': { kind: 'follow', label: '追従のための merge', strengths: ['deny'], targets: false },
  'github:merge-pr': { kind: 'merge', label: 'PR のマージ', strengths: ['ask', 'allow'], targets: true },
  'github:bypass-protection': { kind: 'bypass', label: 'ブランチ保護を迂回するマージ', strengths: ['ask'], targets: false },
  'github:publish-release': { kind: 'release', label: 'リリースの公開や変更', strengths: ['ask', 'allow'], targets: true },
  'github:change-settings': { kind: 'settings', label: 'リポジトリー設定の変更', strengths: ['ask', 'allow'], targets: true },
  'github:run-workflow': { kind: 'workflow', label: 'workflow の起動', strengths: ['ask', 'allow'], targets: true },
  'github:open-pr-to-other-base': { kind: 'base', label: 'デフォルトブランチ以外を base にする PR', strengths: ['deny'], targets: false },
  'ci:add-schedule': { kind: 'schedule', label: '定期実行で動く workflow の追加', strengths: ['deny', 'ask', 'allow'], targets: true },
  'agent:edit-instructions': { kind: 'instructions', label: '指示ファイル(AGENTS.md、CLAUDE.md)の書き換え', strengths: ['ask', 'allow'], targets: true },
  'agent:edit-rules': { kind: 'policy', label: '確認ルール(dotagents.jsonc)の書き換え', strengths: ['ask'], targets: false },
  'agent:credit-ai': { kind: 'attribution', label: 'AI の関与を示す記述', strengths: ['deny', 'allow'], targets: false },
  'check:run-in-subagent': { kind: 'pace', label: 'ビルダーとレビュアーによる push 時とリリース前のチェックの実行', strengths: ['deny'], targets: ['push', 'release'] },
  'message:send': { kind: 'message', label: '他者への連絡や共有', strengths: ['ask', 'allow'], targets: true },
};

// 厳しい順。対象の書き方(glob)が重なったときは、厳しいほうを採る。
const STRENGTHS = ['deny', 'ask', 'allow'];
const strictest = (values) => STRENGTHS.find((strength) => values.includes(strength));
// 対象が分からないか、すべてを指す操作に、guard が付ける印。tag をまとめて push するとき、PR の base や今いるブランチが
// 分からないときに付く。
const UNKNOWN = new Set(['*', 'HEAD']);
// どの対象にも当たる書き方。
const catchAll = (pattern) => /^\*+$/.test(pattern);
const NAME_OF = Object.fromEntries(Object.entries(RULES).map(([name, rule]) => [rule.kind, name]));

export const labelOf = (kind) => RULES[NAME_OF[kind]]?.label ?? kind;
export const canAllow = (kind) => RULES[NAME_OF[kind]]?.strengths.includes('allow') === true;
// 古い `delegated` に書ける種類。`rules` より後に足した決まり(`ci:add-schedule`)は、古い項目からは読まない。
export const DELEGABLE = ['push', 'tag', 'merge', 'release', 'settings', 'workflow', 'instructions', 'message'];
// 任せる(allow)と、確認(ask)の両方を書ける決まり。任せた操作として、オーケストレーターに伝える。
const entrustable = (rule) => rule.strengths.includes('ask') && rule.strengths.includes('allow');

export const glob = (pattern) => new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

const isTable = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const written = (name, pattern, strength) => (pattern === undefined ? `"${name}": ${JSON.stringify(strength)}` : `"${name}": { "${pattern}": ${JSON.stringify(strength)} }`);

// 設定ファイルの中身を、種類ごとの { all, table } に直す。all は対象を絞らない強さ、table は対象の書き方ごとの強さである。
// 読めない行(知らない決まり、その決まりに書けない強さ)は、既定の動作のままにして、ignored に入れる。既定は確認かブロックなので、
// 読めない行で、確認が外れることはない。
const cache = new WeakMap();
export function readRules(declaration) {
  const source = isTable(declaration) ? declaration : {};
  if (cache.has(source)) return cache.get(source);
  const rules = {};
  const ignored = [];
  const slot = (kind) => (rules[kind] ??= { all: null, table: new Map() });
  for (const entry of list(source.delegated)) {
    const at = entry.indexOf(':');
    const kind = at < 0 ? entry : entry.slice(0, at);
    if (!DELEGABLE.includes(kind)) continue;
    if (at < 0) slot(kind).all = 'allow';
    else slot(kind).table.set(entry.slice(at + 1), 'allow');
  }
  if (source.allowAiAttribution === true) slot('attribution').all = 'allow';
  if (source.rules !== undefined && !isTable(source.rules)) ignored.push('"rules"');
  for (const [name, value] of Object.entries(isTable(source.rules) ? source.rules : {})) {
    // 設定ファイルのキーは、利用者が書いた文字列である。constructor のような、どのオブジェクトにもある名前を決まりとして読まない。
    const rule = Object.hasOwn(RULES, name) ? RULES[name] : null;
    if (!rule) {
      ignored.push(`"${name}"`);
      continue;
    }
    // `rules` に書いた決まりは、古い項目から読んだ指定を残さない。読めない行でも残さず、既定の強さ(確認かブロック)にする。
    rules[rule.kind] = { all: null, table: new Map() };
    if (typeof value === 'string') {
      if (rule.strengths.includes(value)) rules[rule.kind].all = value;
      else ignored.push(written(name, undefined, value));
      continue;
    }
    if (!isTable(value) || !rule.targets) {
      ignored.push(`"${name}"`);
      continue;
    }
    for (const [pattern, strength] of Object.entries(value)) {
      const known = Array.isArray(rule.targets) ? rule.targets.includes(pattern) : pattern !== '';
      if (known && rule.strengths.includes(strength)) slot(rule.kind).table.set(pattern, strength);
      else ignored.push(written(name, pattern, strength));
    }
  }
  const result = { rules, protected: list(source.protected), ignored };
  cache.set(source, result);
  return result;
}

// ある種類の、ある対象への強さ。名前がそのまま一致する行、glob で当たる行のうち厳しいもの、対象を絞らない指定、既定の順に読む。
// 対象が分からない操作は、表のどの行にも当たりうるので、印の文字列で読んだ強さと、表のすべての行のうち、いちばん厳しい強さに
// する。こうしないと、`{ "*": "allow", "v*": "ask" }` と書いたプロジェクトで、すべての tag をまとめて push する操作が、
// `*` の行に名前で一致して通ってしまう。古い delegated から読んだ表には allow の行しか無いので、古い項目だけの設定では、
// 印の文字列で読んだ強さ(これまでの判定)と変わらない。
export function strengthOf(policy, kind, target) {
  const entry = policy.rules[kind];
  const fallback = entry?.all ?? RULES[NAME_OF[kind]]?.strengths[0];
  if (!entry?.table.size) return fallback;
  const name = typeof target === 'string' ? target : '';
  const hits = [...entry.table].filter(([pattern]) => glob(pattern).test(name)).map(([, strength]) => strength);
  const matched = entry.table.has(name) ? entry.table.get(name) : hits.length ? strictest(hits) : fallback;
  return typeof target === 'string' && !UNKNOWN.has(target) ? matched : strictest([matched, ...entry.table.values()]);
}

// 共有ブランチとして追加する名前。古い `protected` と、`git:push` か `git:rewrite` の表で確認にした名前である。
// 書き換えは push の一種なので、push を確認にしたブランチは、書き換えと削除も確認する。逆は成り立たないので、
// push の判定(kind が 'push')には、`git:rewrite` にだけ書いた名前を入れない。
export function sharedBranches(policy, kind) {
  const asked = (key) => [...(policy.rules[key]?.table ?? [])].filter(([, strength]) => strength === 'ask').map(([pattern]) => pattern);
  return [...policy.protected, ...asked('push'), ...(kind === 'push' ? [] : asked('rewrite'))];
}

// 任せた操作を、読める形で並べる。オーケストレーターのコンテキストに入れる。
export function allowedOperations(policy) {
  const out = [];
  for (const rule of Object.values(RULES)) {
    if (!entrustable(rule)) continue;
    const entry = policy.rules[rule.kind];
    if (!entry) continue;
    const of = (strength) => [...entry.table].filter(([, value]) => value === strength).map(([pattern]) => pattern);
    const allows = of('allow');
    // 任せていない対象(確認か、ブロック)。
    const asks = [...entry.table].filter(([, value]) => value !== 'allow').map(([pattern]) => pattern);
    // 任せた範囲に、任せていない対象が含まれうるとき(任せた書き方に `*` があるとき)は、除く対象も並べる。
    if (entry.all === 'allow' || allows.some(catchAll)) out.push(asks.length ? `${rule.label}(${asks.join('、')} を除く)` : rule.label);
    else if (allows.length) out.push(`${rule.label}(${allows.join('、')}${asks.length && allows.some((pattern) => pattern.includes('*')) ? `。${asks.join('、')} を除く` : ''})`);
  }
  return out;
}

// `rules` に書くと確認を省ける書き方。hook の確認の文に入れる。対象が分からない操作には、対象を絞らない書き方を示す。
export const allowEntry = (kind, target) => written(NAME_OF[kind], target && !UNKNOWN.has(target) ? target : undefined, 'allow');
