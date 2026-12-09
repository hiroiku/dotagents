// ロールごとに、常にコンテキストに読み込ませる文を組み立てる。どのホストの受け口も、同じこの関数を呼ぶ。
//
// 文は H1 が 2 つである。「dotagents の既定のルール」(core/ の文)と、「このプロジェクトの設定」(`dotagents.jsonc` から導いた事実)。
// 既定のルールは、H2 が分野、H3 が話題で、どの部分をどのロールが読むかは、下の OUTLINE の 1 か所にだけ持つ。
// git は trunk、設計は layered に固定していて、プロジェクトは選べない。合わないプロジェクトは、既定のルールの冒頭のとおり、
// プロジェクトの決めごと(AGENTS.md、ARCHITECTURE.md)が優先する。サブエージェントの仕事の中身は、エージェントの定義(agents/)が持ち、
// ホストがサブエージェントのコンテキストに読み込ませる。利用者が頼んだ場面の手順は、スキルが持つ。

import path from 'node:path';
import { coreText } from './core.mjs';
import { CHECK_STAGES, readDeclaration, REMOVED, removedKeys } from './declaration.mjs';
import { roles } from './roles.mjs';
import { allowedOperations, readRules } from './rules.mjs';
import { PLUGIN_ROOT } from './root.mjs';
import { nameSkills, namingFor } from './skills.mjs';

export { coreText, PLUGIN_ROOT };

export const RULES_TITLE = 'dotagents の既定のルール';
export const SETTINGS_TITLE = 'このプロジェクトの設定(.agents/dotagents.jsonc)';

// 既定のルールの順番と、各部分を読むロール。all はどのロールにも、main はメインのセッション(オーケストレーター)にだけ入る。
// 各部分のファイル(core/<file>.md)は、H3 以下だけを持つ。H2 は、中身のある部分が 1 つでもあるときだけ出す。
export const OUTLINE = [
  { title: '基本方針', parts: [{ file: 'principles', readers: 'all' }] },
  { title: '設計', parts: [{ file: 'design', readers: 'all' }, { file: 'layered', readers: 'all' }, { file: 'testing', readers: 'all' }, { file: 'architecture', readers: 'all' }] },
  { title: '決定と記録', parts: [{ file: 'decisions', readers: 'all' }, { file: 'records', readers: 'main' }, { file: 'documents', readers: 'all' }] },
  { title: '進行', parts: [{ file: 'progress', readers: 'main' }] },
  { title: 'Git', parts: [{ file: 'commits', readers: 'all' }, { file: 'branches', readers: 'main' }] },
  { title: 'GitHub', parts: [{ file: 'github', readers: 'main' }] },
];

// `.agents/dotagents.jsonc` の項目と書き方は、schema の description の 1 か所にだけ書く。エージェントがそこを読めるように、
// plugin の中の実際のパスを示す。パスは、plugin がインストールされた場所によって変わるので、core/ のファイルには書けない。
// そのため、Antigravity の静的なルール(rules/AGENTS.md)には入れず、hook が毎回導いて入れる。
export const SCHEMA_FILE = path.join(PLUGIN_ROOT, 'schema', 'dotagents.schema.json');
const POLICY_TITLE = OUTLINE[0].title;
const schemaNote = () => `\`.agents/dotagents.jsonc\` の項目と書き方は \`${SCHEMA_FILE}\` にある。`;

// readers に挙げた種類の部分のうち、role が読むものを、H2 を付けて並べる。withSchema が真なら、基本方針に schema の場所を添える。
function sections(role, readers, withSchema = false) {
  const reads = (part) => readers.includes(part.readers) && (part.readers === 'all' || role === 'orchestrator');
  return OUTLINE.flatMap(({ title, parts }) => {
    const texts = parts.filter(reads).map((part) => coreText(part.file));
    if (withSchema && title === POLICY_TITLE) texts.push(schemaNote());
    return texts.length ? [[`## ${title}`, ...texts].join('\n\n')] : [];
  });
}

// どのロールにも入る文。Antigravity では、hook ではなく plugin のルール(rules/AGENTS.md)として読み込ませる。
// naming は、スキルの名前の付け方(skills.mjs)。ルールを置くホストでの名前にする。
export const sharedText = (naming = 'plugin') => nameSkills([`# ${RULES_TITLE}`, coreText('preamble'), ...sections('worker', ['all'])].join('\n\n'), naming);

// `dotagents.jsonc` から導かない文。shared が偽のときは、ほかの経路(rules/AGENTS.md)で入るどのロールにも入る部分を外し、
// schema の場所とメインのセッションだけの部分を「(続き)」として返す。同じ文を 2 回読み込ませないためである。
function standing(role, shared = true) {
  if (shared) return [`# ${RULES_TITLE}`, coreText('preamble'), ...sections(role, ['all', 'main'], true)];
  return [`# ${RULES_TITLE}(続き)`, `## ${POLICY_TITLE}\n\n${schemaNote()}`, ...sections(role, ['main'])];
}

// 10.0.0 で読むのをやめた項目(declaration.mjs の REMOVED)が残っているときの案内。黙って読まないと、利用者は書いたとおりに
// 動いていると思い続けるので、利用者と話すオーケストレーターにだけ伝える。`protected` は、読まないと確認が外れる向きに
// 変わるので、そのことを書く。ほかの 3 つは、確認が増えるか、ブロックに戻るか、文が届かなくなる向きである。
const REMOVED_NOTICE = '`.agents/dotagents.jsonc` に、10.0.0 から読まない項目が残っている。書いてあった指定は働いておらず、既定の動作にしている。利用者に、項目ごとに次の先へ書き直して、その項目を消すことを提案する。';
const PROTECTED_NOTICE = '`protected` に書いたブランチは、共有ブランチとして扱っておらず、そこへの push を確認していない。';

function removedNotice(value) {
  const keys = removedKeys(value);
  if (!keys.length) return '';
  const lines = [REMOVED_NOTICE, '', ...keys.map((key) => `- \`${key}\`: ${REMOVED[key]}`)];
  if (keys.includes('protected')) lines.push('', PROTECTED_NOTICE);
  return lines.join('\n');
}

// ビルダーとレビュアーが実行しないチェック。
const HEAVY = { push: ['push 時', 'バッチを push する前'], release: ['リリース前', 'リリースの前'] };

// 設定ファイルはあるのに `checks` を書いていないプロジェクトでは、チェックのコマンドがどのエージェントにも伝わらず、ビルダーと
// レビュアーに重いチェックを実行させない hook も働かない。書くことの提案を、利用者と話すオーケストレーターにだけ入れる。
// 設定ファイルの無いリポジトリーには入れない(ハーネスを入れていないリポジトリーに、入れる提案をしない)。
// チェックの要らないプロジェクトは、`"checks": {}` と書けば、この文は出ない。
const CHECKS_NOTICE = '`.agents/dotagents.jsonc` に `checks` が無いので、チェックのコマンドがエージェントに伝わらず、ビルダーとレビュアーに push 時とリリース前のチェックを実行させない hook も働かない。プロジェクトにある既存のコマンドから選んで `checks` に書くことを、利用者に提案する(チェックが要らないプロジェクトは、`"checks": {}` と書けば、この文は出ない)。';

// `rules` の読めない行は、既定の動作(確認かブロック)のままにする。黙って既定に戻すと、利用者は書いたとおりに動いていると
// 思い続けるので、利用者と話すオーケストレーターにだけ伝える。
const IGNORED_NOTICE = '`.agents/dotagents.jsonc` の `rules` に、決まりの名前か、その決まりに書ける強さとして読めない行がある。その行は使わず、既定の動作にしている。次の行を利用者に伝える。';

function projectFacts({ role, value, error, declared }) {
  const parts = [];
  if (role === 'orchestrator' && error) parts.push(`dotagents.jsonc を読めなかったので、無いものとして動いている。次のエラーを利用者に伝える。\n\nエラー: ${error}`);
  const checks = CHECK_STAGES.filter((key) => typeof value.checks?.[key] === 'string' && value.checks[key]);
  if (checks.length) {
    const lines = ['## チェックのコマンド', '', ...checks.map((key) => `- ${key}: \`${value.checks[key]}\``)];
    const heavy = checks.filter((key) => key in HEAVY).map((key) => HEAVY[key]);
    if (heavy.length && (role === 'builder' || role === 'reviewer')) lines.push('', `${heavy.map(([label]) => label).join('と')}のチェックのコマンドは、${heavy.map(([, when]) => when).join('と')}に、メインのセッションで 1 回だけ実行する。このエージェントがそのまま実行すると、hook がブロックする。対象を絞った実行はブロックしない。`);
    parts.push(lines.join('\n'));
  } else if (role === 'orchestrator' && declared && !error && value.checks === undefined) {
    parts.push(`## チェックのコマンド\n\n${CHECKS_NOTICE}`);
  }
  if (role === 'orchestrator') {
    const rules = readRules(value);
    const allowed = allowedOperations(rules);
    if (allowed.length) parts.push(`## 委任された操作\n\n次の操作は、利用者に確認せずに進める: ${allowed.join('、')}`);
    if (rules.ignored.length) parts.push(`## 読めなかった決まり\n\n${IGNORED_NOTICE}\n\n${rules.ignored.map((line) => `- \`${line}\``).join('\n')}`);
    const removed = removedNotice(value);
    if (removed) parts.push(`## 読まない項目\n\n${removed}`);
  }
  return parts.length ? [`# ${SETTINGS_TITLE}`, ...parts].join('\n\n') : '';
}

// ロールが毎回読む文の字数。hook が入れる文に、ホストが入れるエージェントの定義の本文を加えて数える。
// `dotagents.jsonc` から導いた事実(チェックのコマンド、委任された操作)は、プロジェクトが持つものなので数えない。
// README の字数の目安と、Codex に切らずに渡せるかの確認に使う。
export function standingSize(role) {
  const body = roles().find((definition) => definition.name === role)?.body ?? '';
  return [...standing(role), body].filter(Boolean).join('\n\n').length;
}

// host は、文を受け取るホスト。スキルを、そのホストでエージェントが見る名前で指す。
export function contextFor({ role = 'orchestrator', cwd = process.cwd(), shared = true, host = 'claude' } = {}) {
  const { file, value, error } = readDeclaration(cwd);
  const parts = [nameSkills(standing(role, shared).join('\n\n'), namingFor(host))];
  const facts = projectFacts({ role, value, error, declared: Boolean(file) });
  if (facts) parts.push(facts);
  return parts.join('\n\n');
}
