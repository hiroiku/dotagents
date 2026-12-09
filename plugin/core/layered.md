### レイヤー構成(layered)

層は `app-kernel`、`domain`、`application`、`interface`、`infrastructure`、`frameworks` の 6 つで、依存は外側から内側へ向ける。

import してよい層:

- `app-kernel`: なし
- `domain`: `app-kernel`
- `application`: `app-kernel`、`domain`
- `interface`: `app-kernel`、`application`
- `infrastructure`: `app-kernel`、`application`
- `frameworks`: `app-kernel`、`interface`(コンポジションルートは例外)

`domain` は、ほかの bounded context も import しない。テストは、その層と `app-kernel` だけを import する。

外部パッケージは、性質によって扱いを分ける。

- 純粋な計算のパッケージ(金額の 10 進数計算、日付の計算、検証など)は、`domain` と `application` でも使ってよい。どれを許すかは、プロジェクトが lint の許可リストで決める。ライブラリの型は `domain` の公開する型に出さず、値オブジェクトで包む。
- 実行のたびに結果が変わるもの(UUID の生成、現在時刻、乱数)は、`domain` の中で生成しない。ポートで受け取るか、`application` で生成して渡す。テストで値を固定できるようにするためである。
- I/O、フレームワーク、ベンダーの SDK は、`domain` と `application` で import しない。import するのは `infrastructure` と `frameworks` だけである。

依存の向き、ファイルの配置と命名は、文やレビューではなく、プロジェクトの lint かチェックで検出する。それらを検出する lint がプロジェクトに無ければ、作ることを利用者に提案する。チェックを通すために例外を追加しない。

- `domain` は業務の概念と規則を持ち、bounded context ごとに分ける。bounded context をまたぐ調整は `application` が持つ。
- `application` はユースケースを持つ。外部への依存は、ポート(種類は `port`)として `application` に業務の言葉で宣言し、実装(アダプター、種類は `adapter`)は `infrastructure` に置く。1 つのアダプターは 1 つのポートを実装する。
- 製品、サービス、ベンダー、ライブラリの名前(固有名)は、`infrastructure` と `frameworks` にだけ現れる。識別子、型名、ファイル名、コメント、エラーの文も同じである。内側の層に現れると、接続先を替えたときに、内側の名前も変えることになる。方式や概念を表す一般の語(リポジトリー、キュー、埋め込み、索引)は固有名ではないので、中身と合っていれば、内側の層でも使う。例外は lint で許可した純粋な計算のパッケージで、その名前は `domain` と `application` の import と、値オブジェクトの実装の中にだけ現れてよい。
- 層をまたいで組み立てるのは、デプロイ単位ごとに 1 つのコンポジションルートだけにする。内側は依存を引数で受け取る。コンテナーやリゾルバーを内側へ渡すと、import の関係が実際の依存を表さなくなる。
- 契約に含まれる失敗は `Result` で返し、`throw` は壊れた不変条件にだけ使う。層ごとのエラーは、境界で外側のエラーに包み直し、元のエラーを `cause` に残す。

ファイル、bounded context、ポート、アダプターを追加するとき、移すとき、名前を付けるとき、`app-kernel` に部品を置くときは `dotagents:layered` のスキルを読む。
