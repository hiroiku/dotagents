// ツールの呼び出しを、実行の前に判定する。2 つのホストの受け口が、同じこの関数を呼ぶ。
//
// 返すのは次のどれかである。
//   null                         通す
//   { decision: 'deny', … }      止めて、理由をモデルへ返す
//   { decision: 'ask', … }       利用者に確かめる(確かめる手段のあるホストでだけ返す)
//
// 確かめるのは、外部に影響する操作と、確認ルールそのものを動かす操作だけにする。プロジェクトが `dotagents.jsonc` の
// `rules`(と、古い `delegated`)で任せた操作は通す。読めない形は通す。判定の誤りで、作業そのものを止めないためである。
// 定期実行で動く workflow の追加だけは、書き込みの中身を読めないときに止める。ファイルを編集するツールで書き直せば、読めるからである。
// 決まりの名前と、決まりごとに書ける強さは、rules.mjs が持つ。
// これは誤りを防ぐ仕掛けで、隔離ではない。スクリプトの中に隠した操作までは読まない。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { attribution } from './attribution.mjs';
import { DECLARATION, parseDeclaration, policyOf, readDeclaration } from './declaration.mjs';
import { allowEntry, canAllow, glob, labelOf, readRules, sharedBranches, strengthOf } from './rules.mjs';
import { simpleCommands } from './shell.mjs';
import { isWorkflow, isWorkflowDir, scheduled, scheduleMentions } from './workflow.mjs';

export const CONFIRMED = 'DOTAGENTS_CONFIRMED';

// 守るファイルを書き換えるツール。これ以外は、読むだけとして通す。
const WRITERS = new Set(['sed', 'tee', 'cp', 'mv', 'rm', 'ln', 'truncate', 'dd', 'perl', 'install', 'rsync', 'patch', 'ed']);
// 人へ届くコネクターの操作。
const MESSAGE = /(?:^|[_-])(?:send|reply|forward|share|post|publish|invite|respond)(?:[_-]|$)/;

const PACED = new Set(['builder', 'reviewer']);

// 1 回の判定で、手元の git に尋ねてよい時間と、GitHub に尋ねてよい時間。片方の遅さがもう片方の答えを変えないよう、
// 別々に持つ。合わせても hook の上限(10 秒)より十分短くする。上限を過ぎると、ホストは hook を失敗として扱い、
// 確かめそのものが届かない。
export const LOCAL_MS = 3000;
export const GITHUB_MS = 4000;

// file を実行する関数を返す。最初に呼ばれたときから ms の間だけ答えを待ち、過ぎたら答えが無いもの(null)とする。
export const command = (file, ms) => {
  let until = null;
  return (cwd, ...args) => {
    until ??= Date.now() + ms;
    const left = until - Date.now();
    if (left <= 0) return null;
    try {
      return execFileSync(file, args, { cwd, encoding: 'utf8', timeout: left, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    } catch {
      return null;
    }
  };
};

// 手元の git と、GitHub に尋ねる gh。
export const runners = ({ local = LOCAL_MS, github = GITHUB_MS } = {}) => ({ git: command('git', local), gh: command('gh', github) });

const matches = (patterns, name) => patterns.some((pattern) => glob(pattern).test(name));
const first = (words) => words.find((word) => !word.startsWith('-'));

// プロジェクトが任せた操作か。弱められない決まり(書き換え、保護の迂回、設定ファイルの書き換え)は、rules.mjs が allow を
// 受け付けないので、ここでは任せたことにならない。
export const allowed = (declaration, finding) => strengthOf(readRules(declaration), finding.kind, finding.target) === 'allow';

// ---------------------------------------------------------------- git と gh

// main と master は、デフォルトブランチでなくても共有ブランチとして扱う。デフォルトが develop のプロジェクトでは、
// 本番のブランチがこの名前で残っていることが多く、`dotagents.jsonc` を書くまで、そこへの push が確かめなしで通っていた。
const CONVENTIONAL = ['main', 'master'];

// 共有ブランチ。リモートのデフォルトブランチ、main と master に、`dotagents.jsonc` で追加した名前(rules.mjs の sharedBranches)を
// 合わせる。guarded は書き換えと追従の判定に、pushed は push の判定に使う。`git:rewrite` にだけ書いた名前は、pushed に入らない。
// ask は、git にそのリポジトリーについて尋ねる関数である。
// リモートの既定が記録されていなければ、main と master を既定とみなす。git が答えなければ、どのブランチも既定かも
// しれないので、すべてを共有ブランチとして扱う(外部に影響する側に倒す)。
function guardedBranches(ask, remote, declaration) {
  const head = ask('symbolic-ref', '-q', '--short', `refs/remotes/${remote}/HEAD`);
  const unknown = !head && ask('for-each-ref', '--format=%(refname)', `refs/remotes/${remote}/HEAD`) === null;
  const defaults = head ? [head.slice(remote.length + 1)] : CONVENTIONAL;
  const base = [...(unknown ? ['*'] : []), ...defaults, ...CONVENTIONAL];
  const rules = readRules(declaration);
  return { defaults, guarded: [...new Set([...base, ...sharedBranches(rules)])], pushed: [...new Set([...base, ...sharedBranches(rules, 'push')])] };
}

// git の前に付く大域の指定のうち、次の語を値に取るもの。
const GIT_GLOBAL_VALUED = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--attr-source']);
// 尋ねるときにも渡す指定。どのリポジトリーを見るかと、設定の上書きである。設定の上書きは、設定を読むときにだけ渡す。
const REPO_GLOBALS = new Set(['--git-dir', '--work-tree', '--namespace', '--bare']);
const CONFIG_GLOBALS = new Set(['-c', '--config-env']);

// git の前に付く大域の指定を外し、下位のコマンドと、残りの語と、同じリポジトリーへ尋ねる関数を返す。
function gitCommand(words, cwd, git) {
  let dir = cwd;
  const repo = [];
  const config = [];
  let i = 1;
  while (i < words.length && words[i].startsWith('-')) {
    const word = words[i];
    const taken = GIT_GLOBAL_VALUED.has(word) ? [word, words[i + 1] ?? ''] : [word];
    if (word === '-C') dir = path.resolve(dir, taken[1] || '.');
    const name = word.split('=')[0];
    if (REPO_GLOBALS.has(name)) repo.push(...taken);
    else if (CONFIG_GLOBALS.has(name)) config.push(...taken);
    i += taken.length;
  }
  return {
    dir,
    sub: words[i],
    rest: words.slice(i + 1),
    ask: (...args) => git(dir, ...repo, ...args),
    setting: (...args) => git(dir, ...repo, ...config, 'config', ...args),
  };
}

const isLocalRemote = (ask, remote) => /^(?:\/|\.{1,2}\/|file:)/.test(ask('remote', 'get-url', remote) ?? remote);

// push を読み、外部に影響する操作を返す。
function parsePush(words, cwd, declaration, git) {
  const none = [];
  const { sub, rest, ask } = gitCommand(words, cwd, git);
  if (sub !== 'push') return none;
  const args = [];
  const flags = new Set();
  for (let k = 0; k < rest.length; k += 1) {
    const word = rest[k];
    if (!word.startsWith('-')) args.push(word);
    else if (['-o', '--push-option', '--repo', '--receive-pack', '--exec'].includes(word)) k += 1;
    else flags.add(word.split('=')[0]);
  }
  if (flags.has('--dry-run') || flags.has('-n')) return none;
  const remote = args[0] ?? 'origin';
  // 手元のディスクにあるリモートは、外部ではない。
  if (isLocalRemote(ask, remote)) return none;
  const force = flags.has('--force') || flags.has('-f') || flags.has('--force-with-lease') || flags.has('--force-if-includes');
  const remove = flags.has('--delete') || flags.has('-d');
  const { defaults, guarded, pushed } = guardedBranches(ask, remote, declaration);
  const current = () => ask('symbolic-ref', '-q', '--short', 'HEAD');
  const found = [];
  // 行き先が今いるブランチで、それが分からないとき(git が答えないとき)は、共有ブランチかもしれないものとして扱う。
  const branch = (name, rewrites, removes = false) => {
    const kind = rewrites || removes ? 'rewrite' : 'push';
    if (!name) {
      found.push({ kind, target: 'HEAD' });
      return;
    }
    if (matches(kind === 'rewrite' ? guarded : pushed, name)) found.push({ kind, target: name });
  };
  if (flags.has('--all') || flags.has('--mirror') || flags.has('--branches')) {
    for (const name of defaults) if (matches(guarded, name)) found.push({ kind: force || flags.has('--mirror') ? 'rewrite' : 'push', target: name });
  }
  if (flags.has('--tags') || flags.has('--mirror')) found.push({ kind: 'tag', target: '*' });
  const specs = args.slice(1);
  if (!specs.length && !flags.has('--all') && !flags.has('--mirror') && !flags.has('--tags')) {
    const name = current();
    const upstream = name && ask('rev-parse', '--abbrev-ref', '--symbolic-full-name', `${name}@{upstream}`);
    branch(upstream?.startsWith(`${remote}/`) ? upstream.slice(remote.length + 1) : name, force, remove);
  }
  for (let k = 0; k < specs.length; k += 1) {
    let spec = specs[k];
    if (spec === 'tag') {
      k += 1;
      if (specs[k]) found.push({ kind: 'tag', target: specs[k] });
      continue;
    }
    const forced = force || spec.startsWith('+');
    if (spec.startsWith('+')) spec = spec.slice(1);
    const at = spec.indexOf(':');
    const source = at < 0 ? spec : spec.slice(0, at);
    let target = at < 0 ? spec : spec.slice(at + 1);
    if (target === 'HEAD' || target === '@') {
      branch(current(), forced, remove);
      continue;
    }
    if (target.startsWith('refs/tags/')) {
      found.push({ kind: 'tag', target: target.slice(10) });
      continue;
    }
    if (target.startsWith('refs/heads/')) target = target.slice(11);
    // 守るブランチの名前でなければ、tag かどうかを git に尋ねる。答えが無いときは、バージョン番号の形なら tag として読む。
    const named = at < 0 && !matches(guarded, target) && (ask('rev-parse', '-q', '--verify', `refs/tags/${target}`) || /^(?:[\w.-]+\/)?v?\d+\.\d+/.test(target));
    if (named && !ask('rev-parse', '-q', '--verify', `refs/heads/${target}`)) found.push({ kind: 'tag', target });
    else branch(target, forced, remove || (at >= 0 && source === ''));
  }
  return found;
}

const gitPush = parsePush;

const API_KINDS = [
  [/\/pulls\/\d+\/merge$|\/merges$/, 'merge'],
  [/\/releases(?:\/|$)/, 'release'],
  [/\/dispatches$/, 'workflow'],
  [/rulesets|\/protection|\/environments|\/collaborators|\/hooks|\/actions\/(?:secrets|variables|permissions)|\/pages|\/transfer|\/topics/, 'settings'],
];
// リポジトリーそのものへの書き込み。経路に変数があると区切りを読み違えるので、変数の無い形だけを読む。
const REPO_ROUTE = /^\/?repos\/[^/$]+\/[^/$]+$/;

function ghApi(words, cwd, declaration, git) {
  const args = words.slice(2);
  let method = null;
  let fields = false;
  const bare = [];
  for (let i = 0; i < args.length; i += 1) {
    const word = args[i];
    if (word === '-X' || word === '--method') method = args[(i += 1)];
    else if (/^(?:-X|--method=)./.test(word)) method = word.replace(/^(?:-X|--method=)/, '');
    else if (['-f', '-F', '--field', '--raw-field', '--input'].includes(word)) {
      fields = true;
      i += 1;
    } else if (['-H', '--header', '-q', '--jq', '-t', '--template', '--hostname', '--cache', '-p', '--preview'].includes(word)) i += 1;
    else if (!word.startsWith('-')) bare.push(word);
  }
  const verb = (method ?? (fields ? 'POST' : 'GET')).toUpperCase();
  if (verb === 'GET') return [];
  const route = (bare[0] ?? '').split('?')[0];
  const ref = route.match(/\/git\/refs\/(heads|tags)\/(.+)$/);
  if (ref) {
    if (verb === 'POST') return [];
    if (ref[1] === 'tags') return [{ kind: 'tag', target: ref[2] }];
    return matches(guardedBranches((...query) => git(cwd, ...query), 'origin', declaration).guarded, ref[2]) ? [{ kind: 'rewrite', target: ref[2] }] : [];
  }
  if (verb !== 'POST' && REPO_ROUTE.test(route)) return [{ kind: 'settings', target: 'repo' }];
  const hit = API_KINDS.find(([pattern]) => pattern.test(route));
  return hit ? [{ kind: hit[1], target: route.split('/').slice(3).join('/') || 'repo' }] : [];
}

function gh(words, cwd, declaration, tools) {
  if (words.includes('--help') || words.includes('-h')) return [];
  const [, group, verb] = words;
  const rest = words.slice(3);
  if (group === 'api') return ghApi(words, cwd, declaration, tools.git);
  if (group === 'pr' && verb === 'merge') {
    if (rest.includes('--admin')) return [{ kind: 'bypass', target: '*' }];
    const number = first(rest);
    const base = tools.gh(cwd, 'pr', 'view', ...(number ? [number] : []), '--json', 'baseRefName', '--jq', '.baseRefName');
    return [{ kind: 'merge', target: base || '*' }];
  }
  if (group === 'release' && ['create', 'delete', 'edit', 'upload', 'delete-asset'].includes(verb)) return [{ kind: 'release', target: first(rest) ?? '*' }];
  if (group === 'workflow' && ['run', 'enable', 'disable'].includes(verb)) return [{ kind: 'workflow', target: first(rest) ?? '*' }];
  if (['secret', 'variable'].includes(group) && ['set', 'delete', 'remove'].includes(verb)) return [{ kind: 'settings', target: group }];
  if (group === 'ruleset' && verb && !['list', 'view', 'check'].includes(verb)) return [{ kind: 'settings', target: 'ruleset' }];
  if (group === 'repo' && ['delete', 'edit', 'rename', 'archive', 'unarchive', 'deploy-key'].includes(verb)) return [{ kind: 'settings', target: 'repo' }];
  return [];
}

// ---------------------------------------------------------------- 守るファイル

const INSTRUCTIONS = new Set(['AGENTS.md', 'CLAUDE.md']);
const DECLARATION_PATH = DECLARATION.split(path.sep).join('/');

function fileKind(file) {
  const normal = file.split(path.sep).join('/');
  if (normal === DECLARATION_PATH || normal.endsWith(`/${DECLARATION_PATH}`)) return 'policy';
  return INSTRUCTIONS.has(path.basename(normal)) ? 'instructions' : null;
}

function writtenFiles(command) {
  const args = WRITERS.has(command.words[0]) ? command.words.slice(1).filter((word) => !word.startsWith('-')) : [];
  return [...command.targets, ...args];
}

function editFinding(request) {
  const file = path.resolve(request.cwd, request.file ?? '');
  const kind = fileKind(file);
  if (kind !== 'policy') return kind ? { kind, target: path.basename(file) } : null;
  let before = policyOf({});
  try {
    before = policyOf(parseDeclaration(fs.readFileSync(file, 'utf8')));
  } catch {}
  let after = null;
  try {
    if (typeof request.after === 'string') after = policyOf(parseDeclaration(request.after));
  } catch {}
  // 書き換えたあとの中身が分からないときは、線が動くものとして確かめる。
  return after !== null && after === before ? null : { kind, target: path.basename(file) };
}

// ---------------------------------------------------------------- 定期実行で動く workflow
//
// 定期実行(`on` の `schedule`)は、使われなくなったプロジェクトで止め忘れると、誰も結果を見ないまま動き続ける。
// workflow への書き込みが定期実行を足すかを、書き込む前に読む。すでに定期実行で動いている workflow の書き換えは、
// 足す書き込みではないので見ない。人が手で書いた変更、ほかの所から入ったコミット、すでにある定期実行は、ここを通らない。

const readText = (file) => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
};

// シェルが名前を広げる書き方。どのファイルに当たるかは、hook には分からない。
const WILDCARD = /[*?[\]{}]/;

// file への書き込みが、定期実行を足すか。after は、書き込んだ後の全文で、分からなければ省く。origin は、名前を変える
// 書き込み(mv、パッチの Move to)の、変える前の workflow である。定期実行があるかは、変える前のファイルで読む。
// 足すか分からないときは、unread に、読めなかったもの(書き込みの中身 content か、workflow のきっかけ trigger)を入れる。
function scheduleHit(file, after, origin) {
  const state = typeof after === 'string' ? scheduled(after) : null;
  if (state === false) return null;
  const current = readText(origin ?? file);
  const before = current === undefined ? false : scheduled(current);
  if (before === true) return null;
  // きっかけを読めない workflow は、書き込む前から読めない。schedule という語のある行が変わっていなければ、定期実行は増えていない。
  if (before === null && typeof after === 'string' && scheduleMentions(current) === scheduleMentions(after)) return null;
  const name = path.basename(file);
  const unread = typeof after === 'string' ? 'trigger' : 'content';
  return { kind: 'schedule', target: WILDCARD.test(name) ? '*' : name, ...(state === null ? { unread } : {}) };
}

// ファイルを編集するツールからの書き込み。書き込んだ後の全文が分かれば、そのきっかけを読む。Codex のパッチで全文を
// 組み立てられなかったときは、足した行に schedule という語が無ければ、定期実行を足していないものとして通す(ほかの行を
// 消して、すでにある schedule をきっかけの位置に動かす書き換えまでは、見分けない)。ファイルを移すパッチは、移した先で読む。
function scheduleFinding(request) {
  const patch = request.patch ?? {};
  if (patch.kind === 'delete') return null;
  const source = path.resolve(request.cwd, request.file ?? '');
  const file = typeof patch.movedTo === 'string' ? path.resolve(request.cwd, patch.movedTo) : source;
  if (!isWorkflow(file)) return null;
  const after = typeof request.after === 'string' ? request.after : patch.after;
  if (typeof after !== 'string' && file === source && typeof patch.added === 'string' && !patch.added.includes('schedule')) return null;
  return scheduleHit(file, after, file !== source && isWorkflow(source) ? source : undefined);
}

// 指定があるときだけ、その場でファイルを書き換えるツール。指定が無ければ、読むだけである。perl は、-M と -m の後ろが
// モジュールの名前なので、-i の前に並べられる指定だけを読む。
const SED_IN_PLACE = /^(?:-[A-Za-z]*i|--in-place)/;
const IN_PLACE = { sed: SED_IN_PLACE, gsed: SED_IN_PLACE, perl: /^-[0-9acnlpsw]*i/, yq: /^(?:-[A-Za-z]*i|--inplace)/ };
// 最後の語(か、-t の値)が書き込み先になるツール。
const COPIERS = new Set(['cp', 'mv', 'ln', 'install', 'rsync']);
// 指定を除いた語のすべてが、書き込み先になるツール。
const OVERWRITERS = new Set(['tee', 'truncate']);

// シェルのコマンドによる workflow への書き込み。書き込み先(file)と、分かるときは書き込む中身(after)を返す。見るのは、
// リダイレクト、tee と truncate、その場で書き換える指定の付いた sed と perl と yq、cp と mv と ln と install と rsync の
// 書き込み先、dd の of= である。削除(rm)と、読むだけの使い方(`sed -n`、入力のリダイレクト、workflow を写す元にする cp)は
// 入れない。git を通した書き込み(apply、mv、checkout、restore)、パッチの適用(patch)、ダウンロード(curl、wget)、
// ディレクトリーごとの写し、find や xargs を通した書き込み、スクリプトの中からの書き込みまでは読まない。
function workflowWrites(command) {
  const [head, ...rest] = command.words;
  const plain = rest.filter((word) => !word.startsWith('-'));
  const at = (file) => path.resolve(command.cwd, file);
  const writes = command.outputs.map((file) => ({ file: at(file) }));
  if (OVERWRITERS.has(head) || (Object.hasOwn(IN_PLACE, head ?? '') && rest.some((word) => IN_PLACE[head].test(word)))) {
    writes.push(...plain.map((file) => ({ file: at(file) })));
  } else if (head === 'dd') {
    writes.push(...rest.filter((word) => word.startsWith('of=')).map((word) => ({ file: at(word.slice(3)) })));
  } else if (COPIERS.has(head) && plain.length) {
    // rsync の -t は、書き込み先ではなく、時刻を保つ指定である。
    const into = head === 'rsync' ? undefined : optionValue(rest, '-t', '--target-directory');
    const destination = at(into ?? plain.at(-1));
    const sources = (into === undefined ? plain.slice(0, -1) : plain).map(at);
    // 写す元が 1 つのファイルに決まるときは、その中身を、書き込む中身として読む。ln の写す元は、置く場所からの相対なので読まない。
    const copied = (source, file) => (head === 'ln' ? { file } : { file, after: readText(source), origin: head === 'mv' && isWorkflow(source) ? source : undefined });
    if (isWorkflowDir(destination)) writes.push(...sources.map((source) => copied(source, path.join(destination, path.basename(source)))));
    else writes.push(sources.length === 1 ? copied(sources[0], destination) : { file: destination });
  }
  return writes.filter((write) => isWorkflow(write.file));
}

const UNREAD = {
  content: (name) => `workflow${name}への書き込みを、ブロックしました。書き込んだ後の中身を hook が読めず、定期実行(\`on\` の \`schedule\`)を足す書き込みかどうかを確かめられないためです。ファイルを編集するツールで、書き込んだ後の全文が決まる形(全文の書き込みか、1 か所に決まる置き換え)にして、書き直してください。シェルのコマンドからの書き込みは、中身を読めません。`,
  trigger: (name) => `workflow${name}への書き込みを、ブロックしました。\`schedule\` という語があるのに、きっかけ(\`on\`)を hook が読めず、定期実行を足す書き込みかどうかを確かめられないためです。\`on:\` の下に、きっかけを 1 行に 1 つずつ書く形(別名や併合を使わない形)にして、書き直してください。`,
};

// ブロックするときに、モデルへ返す理由。足すかを確かめられない書き込みには、読める形での書き直し方だけを返す(認める行を
// 案内すると、その workflow への定期実行の追加そのものを認めることになる)。定期実行を足す書き込みには、きっかけの替えを返す。
// 定期実行を認めるのは利用者なので、オーケストレーターには、設定ファイルに書く行も伝える(その書き換えは、利用者に確認される)。
function scheduleReason(request, finding) {
  const name = finding.target === '*' ? '' : `(${finding.target})`;
  if (finding.unread) return UNREAD[finding.unread](name);
  const why = `定期実行(\`on\` の \`schedule\`)で動く workflow の追加${name}を、ブロックしました。定期実行は、使われなくなったプロジェクトで止め忘れると、誰も結果を見ないまま動き続けます。変更(push、PR)、リリース、人の操作(\`workflow_dispatch\`)をきっかけにしてください。`;
  if (request.role !== 'orchestrator') return `${why}定期実行が要るときは、このエージェントからは追加できないので、要ることを報告に書いてください。`;
  return `${why}利用者が定期実行を明示して求めたときだけ、プロジェクトの ${DECLARATION_PATH} の rules に ${allowEntry('schedule', finding.target)} を書いてから、書き込み直してください。同じ決まりがすでにあれば、キーを増やさずに、その表に対象を足してください。`;
}

// ---------------------------------------------------------------- 止める手順
//
// 外部に影響する操作の確かめとは別に、外すと費用が大きく、見分けが確かな手順だけを止めて、理由を返す。任せることはできない。
// 追従の merge と PR の base は、利用者が明示して求めたときに、オーケストレーターが確認済みフラグを付けて実行し直せる。

// merge と pull で、値を 1 つ取る指定。
const GIT_VALUED = new Set(['-m', '-s', '-X', '-F', '--file', '--strategy', '--strategy-option', '--into-name', '--cleanup', '--depth', '--deepen', '--shallow-since', '--shallow-exclude', '-j', '--jobs', '--upload-pack', '-o', '--server-option', '--negotiation-tip']);
// pull.rebase と branch.<名前>.rebase が、真偽のほかに取る値。どれも rebase で取り込む。
const REBASE_MODES = new Set(['merges', 'm', 'interactive', 'i', 'preserve', 'p']);
// git が偽として読む値。
const FALSE = /^(?:false|no|off|0|)$/i;

function positional(words, valued) {
  const out = [];
  for (let k = 0; k < words.length; k += 1) {
    if (!words[k].startsWith('-')) out.push(words[k]);
    else if (valued.has(words[k])) k += 1;
  }
  return out;
}

// 取り込む ref を、ブランチの名前に直す。リモートの名前と refs/ の頭を外す。
function branchOf(ref, remotes) {
  if (ref.startsWith('refs/heads/')) return ref.slice(11);
  const name = ref.replace(/^refs\/remotes\//, '');
  const remote = remotes.find((candidate) => name.startsWith(`${candidate}/`));
  return remote ? name.slice(remote.length + 1) : name;
}

// リモートの名前だけと、<リモート>/HEAD は、そのリモートのデフォルトブランチを指す。
const remoteDefault = (ref, remotes) => remotes.some((remote) => [remote, `${remote}/HEAD`, `refs/remotes/${remote}/HEAD`].includes(ref));

// 設定が無いことを、git が答えなかったことと分けて受け取るための値。
const UNSET = '--default=dotagents-unset';
const unset = (value) => value === 'dotagents-unset';

// rebase で取り込むかを、git が pull.rebase と branch.<名前>.rebase を読むのと同じ意味で読む。範囲(利用者全体、
// リポジトリー、-c)ごとに値が違ってもよいよう、効いている値(最後の 1 つ)を読む。設定が無ければ null、git が
// 答えなければ undefined を返す。git config --type=bool は、どこか 1 つの範囲に merges があるだけで失敗するので使わない。
function rebaseSetting(setting, key) {
  const raw = setting(UNSET, '--get', key);
  if (raw === null) return undefined;
  if (unset(raw)) return null;
  // 値の無いキーは真、空の値は偽で、--get の答えでは区別できない。
  if (raw === '') return setting('--type=bool', '--get', key) === 'true';
  if (/^(?:true|yes|on)$/i.test(raw)) return true;
  if (/^(?:false|no|off)$/i.test(raw)) return false;
  const number = raw.match(/^[-+]?(\d+)[kmg]?$/i);
  if (number) return Number(number[1]) !== 0;
  // merges、interactive とその略は rebase する。読めない値では、git は pull をせずに止まる。どちらも merge の跡は残らない。
  return true;
}

function follow(command, declaration, git) {
  const { sub, rest, ask, setting } = gitCommand(command.words, command.cwd, git);
  if (sub !== 'merge' && sub !== 'pull') return null;
  const flag = (...names) => rest.find((word) => names.includes(word.split('=')[0]));
  if (flag('--abort', '--continue', '--quit', '--skip', '--ff-only', '--help', '-h')) return null;
  const current = ask('symbolic-ref', '-q', '--short', 'HEAD');
  if (!current) return null;
  const args = positional(rest, GIT_VALUED);
  const remotes = (ask('remote') ?? 'origin').split('\n').filter(Boolean);
  const remote = sub === 'pull' && args[0] ? args[0] : 'origin';
  const { guarded } = guardedBranches(ask, remote, declaration);
  // 共有ブランチの上で、作業ブランチを取り込む merge は、統合そのものなので止めない。
  if (matches(guarded, current)) return null;
  if (sub === 'pull') {
    // 指定は後に書いたものが勝つ。指定が無ければ、ブランチごとの設定、pull.rebase の順に読む。
    let rebase = null;
    for (const word of rest) {
      if (word === '-r' || word === '--rebase') rebase = true;
      else if (word.startsWith('--rebase=')) rebase = !FALSE.test(word.slice(9));
      else if (word === '--no-rebase') rebase = false;
    }
    const explicit = rebase !== null;
    if (!explicit) {
      const branch = rebaseSetting(setting, `branch.${current}.rebase`);
      rebase = branch === null ? rebaseSetting(setting, 'pull.rebase') : branch;
      // 設定を読めなければ、rebase するかが分からない。追従の merge は確かなときだけ止める。
      if (rebase === undefined) return null;
    }
    if (rebase) return null;
    // 早送りだけに限っていれば、merge の跡は残らない。
    if (!explicit && !flag('--ff', '--no-ff')) {
      const ff = setting(UNSET, '--get', 'pull.ff');
      if (ff === null || ff === 'only') return null;
    }
    return { kind: 'follow', reason: `rebase なしの git pull は、作業ブランチ(${current})にマージコミットを残します。\`git pull --rebase\` で追従してください。毎回そうする場合は、\`git config pull.rebase true\` を設定してください。` };
  }
  let refs = args.map((ref) => (/^@\{u(?:pstream)?\}$/.test(ref) ? ask('rev-parse', '--abbrev-ref', '--symbolic-full-name', ref) ?? '' : ref));
  if (!refs.length) refs = [ask('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}') ?? ''];
  const shared = refs.filter(Boolean).filter((ref) => remoteDefault(ref, remotes) || matches(guarded, branchOf(ref, remotes)));
  if (!shared.length) return null;
  return { kind: 'follow', reason: `共有ブランチ(${shared.join('、')})の変更に追従するときは、merge ではなく、作業ブランチ(${current})を rebase して取り込んでください(\`git fetch\` のあと \`git rebase ${shared[0]}\`)。マージコミットが残ると、マージするときの差分と履歴が読みにくくなります。` };
}

function optionValue(words, short, long) {
  for (let k = 0; k < words.length; k += 1) {
    const word = words[k];
    if (word === short || word === long) return words[k + 1];
    if (word.startsWith(`${long}=`)) return word.slice(long.length + 1);
    if (short && word.startsWith(short) && word.length > short.length && !word.startsWith('--')) return word.slice(short.length);
  }
  return undefined;
}

// リポジトリーの書き方(OWNER/REPO、HOST/OWNER/REPO、URL)をそろえて、owner/repo にする。
const repoName = (text) => String(text).replace(/\.git$/, '').split(/[/:]/).filter(Boolean).slice(-2).join('/').toLowerCase();

function prBase(command, gh) {
  const { words, cwd, assignments } = command;
  if (words[0] !== 'gh' || words[1] !== 'pr') return null;
  const rest = words.slice(2);
  if (positional(rest, new Set(['-R', '--repo']))[0] !== 'create' || rest.includes('--help') || rest.includes('-h')) return null;
  // 作業はデフォルトブランチへ統合する(git の流れは trunk に固定している)。base にしてよいのは、デフォルトブランチだけである。
  // デフォルトブランチは、GitHub に尋ねる。手元の origin/HEAD は、デフォルトブランチを変えたあとも古いまま残る。
  // 答えが無ければ、違う base へ導かないよう、確かめずに通す。
  let repo;
  try {
    repo = JSON.parse(gh(cwd, 'repo', 'view', '--json', 'nameWithOwner,defaultBranchRef') ?? '');
  } catch {
    return null;
  }
  const target = repo?.defaultBranchRef?.name;
  if (typeof target !== 'string' || !target) return null;
  // ほかのリポジトリーへの PR は見ない。-R と GH_REPO は、同じに読む。
  const named = optionValue(rest, '-R', '--repo') ?? assignments.GH_REPO;
  if (named && repoName(named) !== repoName(repo.nameWithOwner ?? '')) return null;
  const base = optionValue(rest, '-B', '--base') ?? target;
  if (base === target) return null;
  return { kind: 'base', reason: `このハーネスの git の運用(trunk)では、PR の base は ${target}(デフォルトブランチ)にしてください。base を ${base} にする PR の作成はブロックします。` };
}

// 単純なコマンドごとに check で止める手順を探す。オーケストレーターは、そのコマンドに確認済みフラグがあれば通す。
function stopIn(request, check) {
  for (const command of simpleCommands(request.command, request.cwd)) {
    if (!command.words.length) continue;
    const stop = check(command);
    if (!stop) continue;
    if (request.role === 'orchestrator') {
      if (command.assignments[CONFIRMED] === '1') continue;
      return { ...stop, reason: `${stop.reason}利用者が明示して求めたときだけ、先頭に確認済みフラグ ${CONFIRMED}=1 を付けて実行し直してください。` };
    }
    return stop;
  }
  return null;
}

// 追従の merge(手元の判定)と、PR の base(GitHub に尋ねる判定)。
export function procedure(request, declaration, tools) {
  if (request.tool !== 'shell') return null;
  return stopIn(request, (command) => (command.words[0] === 'git' ? follow(command, declaration, tools.git) : null))
    ?? stopIn(request, (command) => (command.words[0] === 'gh' ? prBase(command, tools.gh) : null));
}

// ---------------------------------------------------------------- 判定

export function findings(request, declaration, tools) {
  if (request.tool === 'edit') {
    const hit = editFinding(request) ?? scheduleFinding(request);
    return hit ? [hit] : [];
  }
  if (request.tool === 'connector') {
    const [, server, ...action] = String(request.name ?? '').split('__');
    return MESSAGE.test(action.join('_').toLowerCase()) ? [{ kind: 'message', target: server ?? '*' }] : [];
  }
  // 見つけた操作ごとに、それを行う単純なコマンドに確認済みフラグ(confirmed)があるかを持つ。
  const found = [];
  const commands = simpleCommands(request.command, request.cwd);
  const marked = (command) => command.assignments[CONFIRMED] === '1';
  for (const command of commands) {
    const add = (...hits) => found.push(...hits.map((hit) => ({ ...hit, confirmed: marked(command) })));
    for (const file of writtenFiles(command)) {
      const kind = fileKind(file);
      if (kind) add({ kind, target: path.basename(file) });
    }
    for (const { file, after, origin } of workflowWrites(command)) {
      const hit = scheduleHit(file, after, origin);
      if (hit) add(hit);
    }
    if (!command.words.length) continue;
    const head = command.words[0];
    if (head === 'git') add(...gitPush(command.words, command.cwd, declaration, tools.git));
    else if (head === 'gh') add(...gh(command.words, command.cwd, declaration, tools));
  }
  return found;
}

const describe = (finding) => `${labelOf(finding.kind)}${finding.target && finding.target !== '*' ? `(${finding.target})` : ''}`;

// ビルダーとレビュアーが実行しないチェック。push 時とリリース前のチェックは、バッチを push する前とリリースの前に、メインのセッションで 1 回だけ実行する。
// 時間では切らない。止めるのは、プロジェクトがその段階に置いたコマンドそのものだけで、引数を足して絞った実行は通す。
// 同じコマンドを edit や commit のチェックにも置いているなら、このエージェントの持ち場なので止めない。
const HEAVY_TIERS = [
  ['release', { label: 'リリース前のチェック', when: 'リリースの前' }],
  ['push', { label: 'push 時のチェック', when: 'バッチを push する前' }],
];
const commandLines = (text, cwd) => simpleCommands(text, cwd).map(({ words }) => words.join(' ')).filter(Boolean);

const tierLines = (declaration, key, cwd) => (typeof declaration.checks?.[key] === 'string' ? commandLines(declaration.checks[key], cwd) : []);

function heavyChecks(declaration, cwd) {
  const tier = (key) => tierLines(declaration, key, cwd);
  const own = new Set([...tier('edit'), ...tier('commit')]);
  const heavy = new Map();
  for (const [key, label] of HEAVY_TIERS) for (const line of tier(key)) if (!own.has(line)) heavy.set(line, label);
  return heavy;
}

// 掛けるのは、ビルダーとレビュアーにだけである。長い確かめを任されたほかのサブエージェントまでは縛らない。
function pace(request, declaration) {
  if (request.tool !== 'shell' || !PACED.has(request.role)) return null;
  const heavy = heavyChecks(declaration, request.cwd);
  const hit = heavy.size ? commandLines(request.command, request.cwd).find((line) => heavy.has(line)) : undefined;
  if (hit) {
    const { label, when } = heavy.get(hit);
    return `\`${hit}\` は、${label}として、このプロジェクトの ${DECLARATION_PATH} の checks に書かれたコマンドなので、ブロックしました。このチェックは、${when}に、メインのセッションで 1 回だけ実行します。変更したファイルと、それに依存するテストに絞って実行してください。このチェックを実行していないことは、報告に書いてください。`;
  }
  return null;
}

// ホストが渡すエージェントの名前を、判定で使うロールに直す。サブエージェントでなければオーケストレーターである。
export function roleOf({ agentId, agentType } = {}) {
  if (!agentId && !agentType) return 'orchestrator';
  const name = String(agentType ?? '').split(/[:/]/).pop().replace(/^dotagents-/, '');
  return PACED.has(name) ? name : 'worker';
}

// 1 回の判定の中では、同じ問い合わせを 1 回だけにする。push の読み取りは、確かめと止める手順の両方が使う。
function remembered(tools) {
  const memo = new Map();
  return Object.fromEntries(Object.entries(tools).map(([name, call]) => [name, (cwd, ...args) => {
    const key = JSON.stringify([name, cwd, args]);
    if (!memo.has(key)) memo.set(key, call(cwd, ...args));
    return memo.get(key);
  }]));
}

// request: { tool: 'shell' | 'edit' | 'connector', cwd, role: 'orchestrator' | 'builder' | 'reviewer' | 'worker', canAsk,
//            command,                          … shell
//            file, after,                      … edit(after は書き換えたあとの全文。分からなければ省く)
//            patch: { kind, after, added,      … edit のうち、Codex のパッチ(kind は add、update、delete。after は組み立てた全文、
//                     movedTo },                 added は足した行、movedTo は移した先。workflow の判定だけが読む)
//            name }                            … connector(ツールの名前)
// 判定は 2 つに分かれる。
//
// - 手元の判定(外部に影響する操作、追従の merge、署名、チェック): 手元の git に、手元の時間の内で尋ねる。要る答えが
//   得られなければ、外部に影響するものとして扱う(閉じる側)。gh pr merge の対象(base)だけは GitHub に尋ね、答えが無ければ
//   対象を決めず、任せた種類に当てない。
// - GitHub に尋ねる判定(PR の base): 手元の判定の結果に関わらず、GitHub の時間の内で尋ねる。答えが無ければ
//   止めない(開く側)。
export function decide(request, given) {
  const tools = remembered(given ?? runners());
  const { value: declaration } = readDeclaration(request.cwd);
  if (request.tool === 'shell') {
    // AI の関与を示す記述は、既定でブロックする。プロジェクトが `rules` の `"agent:credit-ai": "allow"`(か、古い
    // `"allowAiAttribution": true`)を書いたときだけ通す。
    const stamp = strengthOf(readRules(declaration), 'attribution') !== 'allow' ? attribution(request.command, request.cwd) : null;
    if (stamp) return { decision: 'deny', kind: 'attribution', reason: stamp };
    const slow = pace(request, declaration);
    if (slow) return { decision: 'deny', kind: 'pace', reason: slow };
    const stop = procedure(request, declaration, tools);
    if (stop) return { decision: 'deny', kind: stop.kind, reason: stop.reason };
  }
  const found = findings(request, declaration, tools);
  // 定期実行で動く workflow の追加は、既定でブロックする。プロジェクトが `rules` の `ci:add-schedule` を `ask` にすれば、下の確認に
  // 回り、`allow` にすれば通る。足すかを確かめられない書き込みは、`ask` でもブロックして、読める形での書き直しを求める。
  // 利用者も、読めない書き込みが定期実行を足すかは判断できないからである。
  const cron = found.find((finding) => {
    if (finding.kind !== 'schedule') return false;
    const strength = strengthOf(readRules(declaration), 'schedule', finding.target);
    return strength === 'deny' || (strength === 'ask' && Boolean(finding.unread));
  });
  if (cron) return { decision: 'deny', kind: 'schedule', reason: scheduleReason(request, cron) };
  const open = found.filter((finding) => !allowed(declaration, finding));
  return open.length ? outward(request, open) : null;
}

function outward(request, open) {
  // 確かめる手段の無いホストでは、モデルが会話で確かめ、確認済みフラグを付けて実行し直す。印は、その操作を行うコマンドに付いているときだけ効く。
  const waiting = request.role === 'orchestrator' && !request.canAsk && request.tool === 'shell' ? open.filter((finding) => !finding.confirmed) : open;
  if (!waiting.length) return null;
  const unique = [...new Map(waiting.map(({ kind, target }) => [`${kind}:${target}`, { kind, target }])).values()];
  const what = unique.map(describe).join('、');
  const base = { kind: unique[0].kind, findings: unique };
  if (request.role !== 'orchestrator') {
    return { ...base, decision: 'deny', reason: `外部に影響する操作です: ${what}。このエージェントからは実行できません。オーケストレーターが行うので、この操作が必要なことを報告に書いてください。` };
  }
  const entries = unique.filter((finding) => canAllow(finding.kind)).map((finding) => allowEntry(finding.kind, finding.target));
  // 同じ決まりのキーを 2 つ書くと、後のキーだけが読まれ、先に書いた対象(共有ブランチの追加など)が消える。表に足すように伝える。
  const how = entries.length ? `毎回の確認を省くには、プロジェクトの ${DECLARATION_PATH} の rules に ${entries.join('、')} を書いてください。同じ決まりがすでにあれば、キーを増やさずに、その表に対象を足してください。` : '';
  if (request.canAsk) return { ...base, decision: 'ask', reason: `外部に影響する操作なので、実行してよいか確認します: ${what}。${how}` };
  return { ...base, decision: 'deny', reason: `外部に影響する操作です: ${what}。利用者に確認して承認を得てから、先頭に確認済みフラグ ${CONFIRMED}=1 を付けたシェルのコマンドで実行し直してください。${how}` };
}
