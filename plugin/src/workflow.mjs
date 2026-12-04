// GitHub Actions の workflow が、定期実行(`on` の `schedule`)をきっかけに持つかを読む。
//
// ハーネスは依存を持たないので、YAML をすべては読まない。読むのは、根の `on` と、その直下に並ぶきっかけの名前だけである。
// `schedule` という語がどこにも無ければ、定期実行は無い。語があるのに `on` を読めない形(別名、併合、波括弧で書いた根など)は、
// 分からないもの(null)として返す。呼び出す側が、止める側に倒す。

import path from 'node:path';

// GitHub が workflow として読むのは、`.github/workflows` の直下にある .yml と .yaml である。そのディレクトリーが
// リポジトリーの根にあるかは見ない。
const WORKFLOW_FILE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/;
const WORKFLOW_DIR = /(?:^|\/)\.github\/workflows\/?$/;
const slashed = (file) => file.split(path.sep).join('/');

export const isWorkflow = (file) => WORKFLOW_FILE.test(slashed(file));
export const isWorkflowDir = (file) => WORKFLOW_DIR.test(slashed(file));

// 引用符の外にある注釈(行頭か、空白の後の #)を外す。
function uncomment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') i += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

const indentOf = (line) => line.length - line.trimStart().length;
const unquoted = (text) => text.trim().replace(/^(['"])(.*)\1$/, '$2');

// 波括弧か角括弧で書いた `on` の、いちばん外側に並ぶ名前に schedule があるか。括弧が閉じなければ、分からない。
// 内側の名前(手動の起動の入力に付けた schedule など)は、きっかけではないので読まない。
function flowHasSchedule(text) {
  let depth = 0;
  let quote = null;
  let outer = '';
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = null;
      else if (depth === 1) outer += c;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[' || c === '{') {
      depth += 1;
    } else if (c === ']' || c === '}') {
      depth -= 1;
      if (depth === 0) return outer.split(',').some((part) => part.split(':')[0].trim() === 'schedule');
    } else if (depth === 1) {
      outer += c;
    }
  }
  return null;
}

// `on` の値(同じ行に書いた value と、字下げして続く body)から、直下のきっかけに schedule があるかを読む。
// 括弧で書いた値は、閉じる括弧が字下げ無しで置かれることがあるので、後ろの行のすべて(rest)から、括弧が閉じる所までを読む。
function triggerHasSchedule(value, body, rest) {
  const inline = value.trim();
  if (inline.startsWith('[') || inline.startsWith('{')) return flowHasSchedule([inline, ...rest].join('\n'));
  // 別名(*)、錨(&)、タグ(!)、複数行の文字列(| と >)は、きっかけの並びとして読めない。
  if (inline) return /^[&*!|>]/.test(inline) ? null : unquoted(inline) === 'schedule';
  if (!body.length) return false;
  const level = indentOf(body[0]);
  let unclear = false;
  for (const line of body) {
    const depth = indentOf(line);
    if (depth > level) continue;
    const entry = line.trim().replace(/^-\s+/, '');
    const name = depth === level ? /^(['"]?)([A-Za-z_][\w-]*)\1\s*(?::(?:\s|$)|$)/.exec(entry) : null;
    if (name?.[2] === 'schedule') return true;
    if (!name) unclear = true;
  }
  return unclear ? null : false;
}

// 注釈と空の行を外した行の並び。先頭の BOM は、字下げとして数えないように外す。
const contentLines = (text) => String(text).replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => uncomment(line).trimEnd()).filter((line) => line.trim() && !/^(?:---|\.\.\.)(?:\s|$)/.test(line));

// schedule という語のある行。きっかけを読めない workflow で、書き換えの前と後を比べるために使う。
export const scheduleMentions = (text) => contentLines(text).filter((line) => line.includes('schedule')).map((line) => line.trim()).join('\n');

// workflow の本文が、定期実行をきっかけに持つか。持てば true、持たなければ false、読めなければ null を返す。
export function scheduled(text) {
  const lines = contentLines(text);
  if (!lines.some((line) => line.includes('schedule'))) return false;
  const root = indentOf(lines[0]);
  let found = false;
  let unclear = false;
  for (let i = 0; i < lines.length; i += 1) {
    if (indentOf(lines[i]) !== root) continue;
    const key = /^(?:on|"on"|'on')\s*:(?:\s+(.*))?$/.exec(lines[i].trim());
    if (!key) continue;
    found = true;
    const body = [];
    for (let k = i + 1; k < lines.length && indentOf(lines[k]) > root; k += 1) body.push(lines[k]);
    const has = triggerHasSchedule(key[1] ?? '', body, lines.slice(i + 1));
    if (has) return true;
    if (has === null) unclear = true;
  }
  return found && !unclear ? false : null;
}
