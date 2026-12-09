// プロジェクトの `.agents/dotagents.jsonc`。プロジェクトが自分で書き、仕組み(hook)が読む。どの項目も省ける。
// コメント(`//`、`/* */`)と末尾のカンマを書ける(jsonc.mjs)。古い名前の `dotagents.json` は読まない。
//
//   rules      決まりごとに、hook がどう当てるか。決まり → 対象 → 強さ(deny、ask、allow)の順に書く。決まりの名前と、
//              決まりごとに書ける強さは、rules.mjs が持つ。
//   checks     チェックごとのコマンド(edit、commit、push、release)。エージェントのコンテキストにチェックのコマンドとして入る。
//              hook はチェックを実行しない。push と release に置いたコマンドは、ビルダーとレビュアーが実行するとブロックする。
//              ファイルがあってこの項目が無いあいだは、書くことの提案が、オーケストレーターのコンテキストに入る(context.mjs)。
//
// どちらも、確認ルールを動かすか、hook がブロックするコマンドを決める。書き換えは、それ自体を確かめる(guard.mjs の policy)。
//
// 10.0.0 で読むのをやめた項目(下の REMOVED)は、残っていても読まない。書いてあった指定は働かず、既定の動作になる。
// 残っているあいだは、書き直す先を、オーケストレーターのコンテキスト(context.mjs)と `sync` の出力(cli/)が案内する。
// `style`(git と設計のスタイルの選択)と `outward` も読まない。こちらは案内も出さない。
//
// 時間や数の上限は、ここに持たない。数値は決まりとして読まれ、状況に合わなくても守られる。上限が要るプロジェクトは、
// 理由と一緒に AGENTS.md に書く。

import fs from 'node:fs';
import path from 'node:path';
import { parseJsonc } from './jsonc.mjs';

export const DECLARATION = path.join('.agents', 'dotagents.jsonc');
// 読む項目。schema/dotagents.schema.json の項目と一致することを、テストが守る。`$schema` はエディターのための指定で、読まない。
export const KEYS = ['$schema', 'rules', 'checks'];
export const CHECK_STAGES = ['edit', 'commit', 'push', 'release'];
const POLICY_KEYS = ['rules', 'checks'];
// 10.0.0 で読むのをやめた項目と、書き直す先。値は、案内(context.mjs、cli/)の箇条書きにそのまま入れる。
export const REMOVED = {
  protected: '`rules` の `"git:push": { "<ブランチ>": "ask" }`',
  delegated: '`rules` に、決まりごとの `allow`(例: `push:develop` は `"git:push": { "develop": "allow" }`、`tag` は `"git:push-tag": "allow"`)',
  allowAiAttribution: '`rules` の `"agent:credit-ai": "allow"`',
  decisions: 'AGENTS.md(作業の手順)か `ARCHITECTURE.md`(技術の選定、構成、配置、不変条件)',
};

// コメントと末尾のカンマを許す。読めなければ、行と列を添えて投げる。
export function parseDeclaration(text) {
  const value = parseJsonc(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('dotagents.jsonc は、全体を 1 つのオブジェクト({ … })で書いてください');
  return value;
}

// cwd から上へたどり、最初に見つかった `dotagents.jsonc` を読む。worktree の中では、その worktree のものが先に見つかる。
export function findDeclaration(cwd) {
  let dir = path.resolve(cwd);
  for (;;) {
    const file = path.join(dir, DECLARATION);
    if (fs.existsSync(file)) return file;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function readDeclaration(cwd) {
  const file = findDeclaration(cwd);
  if (!file) return { file: null, root: null, value: {} };
  const root = path.dirname(path.dirname(file));
  try {
    return { file, root, value: parseDeclaration(fs.readFileSync(file, 'utf8')) };
  } catch (error) {
    return { file, root, value: {}, error: String(error.message ?? error) };
  }
}

export const policyOf = (declaration) => JSON.stringify(POLICY_KEYS.map((key) => declaration?.[key] ?? null));

// 設定に残っている、読むのをやめた項目の名前。値の形は見ない(空の配列や false でも、残っていれば返す)。
export const removedKeys = (declaration) => Object.keys(REMOVED).filter((key) => declaration && typeof declaration === 'object' && Object.hasOwn(declaration, key));
