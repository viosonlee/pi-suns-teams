# TUI 子エージェント監視の設計と実装

状態：監視機能は `main` のソースに統合済みです。現在の公開版にはまだ含まれません。
基準：pi-teams v1.4.2。既存の有界な永続化、lease/attempt のフェンス、Phase Gate、報告証拠、Native/Hosted の違い、退役処理を維持します。

## 1. 目的

- 子エージェントの担当、タスク、実際のモデル、経過時間、最近の活動を確認できる。
- 正常動作、モデル／ネットワーク待ち、長時間ツール、繰り返し、古い telemetry、報告未配達のプロセス終了、runtime 未ロード・退役を区別する。
- 新しいモデル会話や writer を作らずに、子の最近の活動を確認できる。
- 監視によって親 JSONL、メモリ、子プロセス、API 呼び出しが無制限に増えない。

## 2. 入口と画面

- `/team agents`：Pi TUI に一覧と選択中の詳細を表示する。
- `/team agents <task-id-or-session-id>`：該当する子の詳細を開く。
- `/team agents --watch`：入力欄を使い続けられる簡易 widget を表示する。
- `/team agents --watch off`：widget と更新処理を停止する。
- `/team agents --json`：TUI 以外でも使える有界な読み取り専用 snapshot を返す。
- 画面を開いてもモデル呼び出し、結果収集、台帳更新、派遣は行わない。

一覧にはタスク名、ロール、実行段階、health、実際／設定モデル、attempt 経過時間、最終活動時刻を表示します。異常、実行中、配達済みの順にし、更新後も選択中の子を維持します。ロール・モデル・状態で絞り込み、タイトルとIDを検索します。状態は文字でも示し、狭い幅では縦並びにします。

キー操作は方向キーで選択、Enter で詳細、Tab で詳細タブ切替、`/` で検索、`r` でローカル更新、Esc で戻る／閉じるです。停止などの操作は誤入力しやすい単キーに割り当てません。

詳細は次の情報を扱います。

1. 概要：受け入れ条件、タスク／実行／health 状態、モデル出所、attempt、transport、開始、最終サンプル、runtime 確認。
2. 活動：ツール開始／終了、短い対象名、エラー、再試行、モデル変更、進捗イベントのページ表示。
3. 診断：理由、確度、根拠イベントと時刻、しきい値、欠けている証拠、安全な次の手順。
4. 報告／ログ：公開済みの直近出力、元レポートの場所、有界な transcript ページ。

private chain-of-thought、資格情報、環境変数の全出力、コマンド引数、端末制御文字は既定で表示しません。

## 3. 独立した状態軸

- タスク状態：既存台帳の ready/running/reported/reviewing/done など。
- 実行段階：starting、waiting-model、streaming、tool、idle、shutdown など。
- health：normal、needs-attention、repetition-observed、telemetry-stale、exit-unreconciled、unknown。

health 診断は受け入れ、lease、台帳状態を変更しません。たとえばタスクが reviewing、runtime が未ロード、health が normal という組み合わせも有効です。PID はプロセスの存在だけを示し、heartbeat や token は活動だけを示します。古い heartbeat だけで停止を断定しません。

## 4. モデルの出所

派遣時の要求 provider/model、思考レベルと出所（呼び出し上書き、role 上書き、team 設定、role profile、継承値）を記録します。子の起動と model_select、セッション journal から選択モデルを観測し、assistant 最終メッセージの metadata から実応答モデルを記録します。仮想モデルの選択と物理 provider の応答は別の値です。

要求値、子が選んだモデル、最後の応答モデル、思考レベルは出所と観測時刻を添えて区別します。観測前に要求値を実際のモデルとして表示しません。resume は既存セッションのモデル意味を保ち、Hosted のモデルを切り替えたとは表示しません。token／cost は根拠がある場合だけ表示し、実測のない速度や厳密な費用を捏造しません。

## 5. 観測の構成

小さな collector が構造化された事実を出し、pure reducer が一覧と診断を導き、TUI が上限付き snapshot を描画します。

Native では親 runner が sessionId、runId、taskId、要求設定、PID とプロセス開始識別子を渡し、終了イベントを終了の根拠にします。子拡張は model/tool/message/settled/shutdown を観測し、親ごとの private directory に snapshot を原子的に書きます。親は自分が所有するファイルだけを読み、更新のたびに sessions 全体を走査しません。

Hosted では公開 host capability と検証済みの子拡張観測を利用します。画面表示のための `check_subsession` ポーリング、private host object、daemon heap の読み取りはしません。得られない事実は推測せず unknown と表示します。

telemetry identity には schema version、parent/session/run ID、sequence、発生時刻、サンプル時刻を含め、所有者と attempt を照合し、古い順序のデータを捨てます。PID による操作はプロセス識別を検証した場合だけ許可します。読み取り専用監視は台帳永続化が失敗しても利用でき、変更操作は既存の失敗ゲートに従います。

## 6. 上限と保存

telemetry は親 SessionManager／JSONL や復旧 sidecar とは分離し、タスク復旧の必須データにしません。実装の上限は現在、snapshot 1件あたり16 KiB、活動32件、親画面の一覧100件です。活動の保存は最大毎秒1回、実行中 heartbeat は5秒ごと、画面更新は毎秒、widget は2秒ごとです。token ごとのディスク記録はしません。

パネル／widget を閉じたら表示 reader timer を止めます。子ごとに timer や process を作りません。親 runner が確認した Native の終了コードは短期 runtime cache の退避後も snapshot に保持し、結果の台帳反映まで診断に利用できます。実際の退役が確認された後に使い捨て telemetry を削除し、lease や復旧証拠は削除しません。

## 7. 診断

診断は根拠と確度を併記し、未検証の「停止中」ラベルを出しません。時間のしきい値は注意の提案であり、停止判定ではありません。

- 同じ正規化 read-only tool 入力と結果 fingerprint が直近12件に3回以上あれば繰り返しを表示します。実装では A-B の交互反復も検出します。
- edit/write の呼び出しだけでは進捗と見なしません。64 KiB 以下のファイル内容が成功後に変わった場合だけ繰り返し履歴を解除します。失敗／no-op は解除しません。
- モデル待ち120秒、ツール実行180秒で注意を出します。長時間の build/test/SSH を自動停止しません。
- heartbeat が20秒以上古ければ telemetry stale としますが、それだけでプロセス終了を判定しません。
- Native の終了と結果未配達を照合し、exit-unreconciled を表示します。task を done にしません。
- 同じエラー fingerprint が3回以上で注意を表示します。エラー本文は保存しません。

正常な長考、承認待ち、意図した backoff、時間のかかるツール、実際に変更した後の再確認は誤検出ケースとして検証します。判定状態は attempt ごとに有界に保ち、返工後に古い警告を引き継ぎません。

## 8. 操作と非対象

既定は読み取り専用です。自動 kill/restart/model switch/acceptance はしません。停止、steer、resume、返工を追加する場合は既存の台帳ガードを使い、終了の証明、範囲と epoch を確認し、曖昧な停止状態を事実どおり表示します。完全退役セッションを resume しません。`pi --session` で2つ目の writer を作りません。

runtime 未ロードと transcript 削除を区別します。退役済み行は軽量 tombstone とし、確認のために定期的に再オープンしません。terminal multiplexer は本機能の範囲外であり、自動的な role 別 MCP 抑制も監視とは別の host capability です。

## 9. 実装と検証の範囲

今回の実装は、Native-first の bounded collector、実モデルの区別、読み取り専用一覧／詳細／widget、繰り返し・待機・stale／exit 診断を含みます。Hosted で識別できない情報は unknown とします。

検証は全既存テスト、isolated provider を用いた Native CLI、実 Pi TUI の PTY（一覧、詳細、狭い幅、widget 開閉）を含みます。大規模子セッション負荷試験、数百 MiB の session detail paging、停止／steer／resume／export 操作、Hosted の完全な telemetry は今回の実装に含めません。
