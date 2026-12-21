export type ErrorCategory =
  | 'setup'
  | 'locator'
  | 'agent'
  | 'runtime'
  | 'config';

export interface ErrorEntry {
  code: string;
  category: ErrorCategory;
  symptom: string;
  cause: string;
  fix: string;
  chapterSlug: string;
  chapterLabel: string;
}

export const ERROR_ENTRIES: readonly ErrorEntry[] = [
  {
    code: 'NODE_UNSUPPORTED',
    category: 'setup',
    symptom:
      'CLI 起動直後または `e2e/runner` の API 呼び出し時に実行環境非対応エラーで終了します。',
    cause:
      'Node.js が ^22.22.3 または >=24.8.0 の要件を満たしていない、Bun が 1.4.3 未満、Deno など未対応のランタイムで実行した、または Bun 上で `e2e/runner`（`run` / `list` / `explore` / `openHost`）を呼び出しました。',
    fix: 'Node.js 22 系の 22.22.3 以降または 24.8.0 以降へ切り替え（23 系は対象外）、Bun を使う場合は 1.4.3 以降かつ CLI 実行にします（`e2e/runner` は Node.js で実行します）。`node -v` と `npx e2e doctor` で確認します。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'TYPESCRIPT_COMPILER_UNAVAILABLE',
    category: 'setup',
    symptom:
      'TypeScript の設定ファイルやテストファイルのコンパイル開始時に失敗します。',
    cause:
      'oxc のネイティブバインディング（`@oxc-transform/binding-*` 等）が `--omit=optional` や別 OS の lockfile により未導入になっています。',
    fix: '`--omit=optional` を外し、lockfile と `node_modules` を再生成して依存関係を入れ直します。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'IMAGE_CODEC_UNAVAILABLE',
    category: 'setup',
    symptom:
      'スクリーンショットの撮影・比較（`toHaveScreenshot` 等）の初回実行時に失敗します。',
    cause:
      'PNG 読み書きを担う `@napi-rs/image` のプラットフォーム向けネイティブバインディングが導入されていません。',
    fix: 'optional dependencies を含めて再インストールし、対応アーキテクチャの環境で実行します。',
    chapterSlug: '11-page-objects-and-visual',
    chapterLabel: '第 11 章 ページオブジェクトとビジュアル比較',
  },
  {
    code: 'BROWSER_INSTALL_FAILED',
    category: 'setup',
    symptom: 'テスト実行前のブラウザ自動セットアップが失敗します。',
    cause:
      'ブラウザのダウンロードまたはインストール自体が失敗しました（例として、ネットワーク遮断、プロキシ設定不足、キャッシュディレクトリの権限不足）。',
    fix: 'ネットワーク環境とプロキシ変数を確認し、`npx e2e doctor` で導入状況を点検して再試行します。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'APP_UNREACHABLE',
    category: 'setup',
    symptom:
      'テスト対象アプリへ接続できず、起動待ちタイムアウトまたは接続失敗になります。',
    cause:
      '`app.url` にアプリが応答していない、`app.command` が起動前に異常終了した、または `startupTimeout` を超過しました。',
    fix: '`app.url` のポートと `app.command` の手動起動結果を確認し、起動に時間がかかる場合は `startupTimeout` を延ばします。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'APP_ALREADY_RUNNING',
    category: 'setup',
    symptom:
      '`app.command` 起動前に既に別プロセスがポートを使用中として停止します。',
    cause:
      '`readyUrl` がすでに疎通可能であり、かつ `reuseExisting: true` が指定されていません。',
    fix: '既存のサーバーを停止するか、ローカル開発時のみ `app.command.reuseExisting: true` を設定します。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'SERVICE_START_FAILED',
    category: 'setup',
    symptom:
      'テストが始まる前に `service "<名前>"` で始まるエラー（`failed to start: <原因>`、`finished without yielding`、`didn\'t yield within <秒数> seconds` など）が表示され、終了コード 3 で止まります。',
    cause:
      'service の `start` が例外を投げた、`yield` せずに終わった、非同期ジェネレータではない、または `startupTimeout`（既定 60 秒）以内に `yield` しませんでした。起動済みの service は止められます。',
    fix: 'メッセージの原因（ポートの衝突など）を直します。起動に時間がかかる依存なら `defineService` の `startupTimeout` を延ばし、`start` に渡る `signal` を起動と待ちの処理に渡します。',
    chapterSlug: '15-services',
    chapterLabel: '第 15 章 外部サービス連携（services）',
  },
  {
    code: 'AUTH_CREDENTIAL_UNAVAILABLE',
    category: 'setup',
    symptom:
      '認証情報を使うステップや `credentials.user()` 呼び出しで即座に失敗します。',
    cause:
      '`config.credentials` に指定名が存在しない、ランナー外から呼んだ、またはパスワードのプロバイダ関数が 6 文字未満（もしくは文字列以外）を返しました（静的な値が 6 文字未満の場合は `INVALID_CONFIG` になります）。',
    fix: '`e2e.config.ts` の `credentials` 定義と対応する環境変数を確認し、プロバイダ関数を使う場合は 6 文字以上の文字列を返すようにします。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'AUTH_CREDENTIAL_INVALID',
    category: 'setup',
    symptom:
      '設定済みのユーザー資格情報でサインインを試みても、アプリ側に拒否されます。',
    cause:
      'テスト用アカウントのメールアドレス・パスワードが誤っているか、アカウントが無効化されています。',
    fix: 'テスト環境で対象ユーザーがログイン可能か手動確認し、`credentials` の値またはシードデータを修正します。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'SECRET_UNAVAILABLE',
    category: 'setup',
    symptom:
      '`secrets.get()` や `@e2e-dev/core` の `host.secret()` による機密値の解決に失敗します。',
    cause:
      '`config.secrets`（または `launch` の `secrets`）に未登録の名前を指定した、`config.secrets` のプロバイダ関数が 6 文字未満の値を返した、またはエンジン側で宣言していないシークレットを参照しました（静的な値が 6 文字未満の場合は `INVALID_CONFIG` になります）。',
    fix: '`e2e.config.ts` の `secrets` と環境変数 `E2E_SECRET_*`、または `launch({ secrets })` に参照名が 6 文字以上の値で登録されているか確認します。`config.secrets` でプロバイダ関数を使う場合は、6 文字以上の文字列を返すようにします。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'SESSION_CONTRACT',
    category: 'setup',
    symptom:
      'setup テストが失敗し、そのセッションを使うテストが `setup-failed` としてスキップされます。',
    cause:
      'setup テストが、`sessions` で宣言した名前を保存せずに終わった、同じ名前を 2 回保存した、または宣言していない名前を保存しました。',
    fix: '`sessions` に宣言した名前を、本体でちょうど 1 回ずつ `session.save()` します。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'SESSION_UNAVAILABLE',
    category: 'setup',
    symptom: '認証済みセッションを前提とするテストが実行前に失敗します。',
    cause:
      'テストが消費する `session` を生成する setup テストが今回の実行対象に含まれていません。',
    fix: '該当セッションを生成する setup テストを絞り込み対象に含めるか、設定の `tests` グロブを見直します。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'SESSION_EXPIRED',
    category: 'setup',
    symptom:
      '保存済みセッションまたは `@e2e-dev/core` の `SessionState` の復元・インポート時に有効期限エラーになります。',
    cause:
      '認証セッションまたは `SessionState` の有効期限が切れている、あるいは setup テストが現在時刻以前の期限を保存しました。',
    fix: 'setup テストや単体スクリプトでサインインし直してセッションを作り直し、期限計算ロジックを見直します。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'CONFIG_NOT_FOUND',
    category: 'config',
    symptom:
      'コマンド実行時に設定ファイルが見つからず終了コード 2 で終了します。',
    cause:
      'カレントディレクトリからリポジトリルートまでに `e2e.config.ts` 等が存在しない、または `--config` のパスが誤っています。',
    fix: 'プロジェクトルートで実行しているか確認し、未作成なら `npx e2e init` で `e2e.config.ts` を生成します。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'CONFIG_LOAD_FAILED',
    category: 'config',
    symptom: '`e2e.config.ts` の読み込み・評価中に例外が発生します。',
    cause:
      '未インストールパッケージの import、誤ったサブパス参照、または設定評価時のランタイム例外が起きています。',
    fix: 'エラーメッセージに示されたモジュールや構文を確認し、依存関係の追加と設定ファイルの修正を行います。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'INVALID_CONFIG',
    category: 'config',
    symptom:
      '設定検証に失敗し、テスト実行が始まる前に終了コード 2 で終了します。',
    cause:
      '未知の設定キー、範囲外の値、`web()` オプション誤り、廃止キーの残存など設定契約に違反しています。',
    fix: 'エラー出力が示す対象キーと候補名を確認し、`e2e` の設定スキーマに合わせて修正します。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'NO_TESTS',
    category: 'config',
    symptom: '実行可能なテストが見つからずエラー終了します。',
    cause:
      '`tests` グロブに一致するファイルがない、ファイル名が `*.e2e.ts` でない、除外パターンやフィルタですべて除外されました。',
    fix: '`e2e.config.ts` の `tests` 設定とファイル名を確認し、0 件を許容したい場合のみ `--pass-with-no-tests` を付けます。',
    chapterSlug: '01-setup-and-first-run',
    chapterLabel: '第 01 章 セットアップと初回実行',
  },
  {
    code: 'NO_LAST_RUN',
    category: 'config',
    symptom:
      '`--last-failed` を付けた実行が、テストを始める前に終了コード 2 で終了します。',
    cause:
      '前回の実行が書く場所に `report.json` が無い、またはそこにあるファイルが `report-1` 形式のレポートではありません。',
    fix: '一度 `--last-failed` を付けずに実行してから、再度 `--last-failed` で実行します。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'APP_URL_REQUIRED',
    category: 'config',
    symptom:
      '相対パスでの遷移や `request` の呼び出しが、終了コード 2 で失敗します。',
    cause:
      'ターゲットが `app.url` を宣言していないのに、相対 URL を使いました。または `app.command` があるのに、起動を待つための `app.url` も `app.readyUrl` もありません。',
    fix: 'エンジンなしのターゲットでは、環境変数（`API_URL` など）から組み立てた絶対 URL を渡します。`app.command` を使うなら、`app.url` か `app.readyUrl` を書きます。',
    chapterSlug: '10-api-testing',
    chapterLabel: '第 10 章 API テスト',
  },
  {
    code: 'INVALID_CHANGED_SINCE',
    category: 'config',
    symptom:
      '`--changed-since` を付けた実行や `e2e explore` が、始まる前に終了コード 2 で失敗します。',
    cause:
      '指定した ref がチェックアウトのコミットを指していない、または HEAD と履歴を共有していません（浅いクローンなど）。git リポジトリでない、git が無い、値が空や `-` で始まる場合も同じです。',
    fix: 'CI の checkout に `fetch-depth: 0` を付けて履歴を取り、ref の名前（`origin/main` など）を確かめます。',
    chapterSlug: '13-explore',
    chapterLabel: '第 13 章 explore',
  },
  {
    code: 'SESSION_TEST_UNSUPPORTED',
    category: 'config',
    symptom:
      '`e2e mcp` の `open_session` に `test` を渡すと、テストを開けず、ツールのエラーとして返ります（MCP サーバーは動き続けます）。',
    cause:
      '選んだテストが、1 つだけでは実行できない種類でした。serial グループのメンバー、setup テストの `session` から始まるテスト、複数の agent で走るテストが当たります。',
    fix: '`npx e2e run <ファイル>:<行>` で実行します。途中の画面を見たいときは、`--step` で止めて `open_session { attach }` を使います。',
    chapterSlug: '14-coding-agents-mcp-bug-bash',
    chapterLabel: '第 14 章 コーディングエージェント、MCP、bug bash',
  },
  {
    code: 'COLLECTION_ERROR',
    category: 'config',
    symptom: 'テストファイルの収集段階で構文・登録ルール違反として失敗します。',
    cause:
      'フィクスチャ引数を分割代入で書いていない、廃止された `requires` を使っている、フィクスチャの循環参照や `scope` 不一致がある、または `e2e.config.ts` に未定義の `agent` 名や setup 未定義の `session` 名をテストで指定しています（未定義の `agent` 名は `--exclude-tag` や別ディレクトリの指定時でも収集段階で失敗します）。',
    fix: "引数は `async ({ screen }) => {}` 形式で記述し、プラットフォーム指定には `platforms: ['web']` を使います。名前付き `agent` はテストファイルを置く前に `e2e.config.ts` の `agents` へ定義し、`session` を消費するテストには対応する `test.setup` を用意します。",
    chapterSlug: '04-test-structure',
    chapterLabel: '第 04 章 テストの構造',
  },
  {
    code: 'ONLY_IN_CI',
    category: 'config',
    symptom: 'CI 環境でのみテスト収集時にエラーで停止します。',
    cause:
      'デバッグ用の `test.only` や `describe.only` がコードに残ったままコミットされています。',
    fix: '`.only` をすべて削除してからコミット・再実行します。',
    chapterSlug: '12-ci-and-reporters',
    chapterLabel: '第 12 章 CI とレポーター',
  },
  {
    code: 'TEST_SETUP_FAILED',
    category: 'config',
    symptom:
      'テスト前提条件の準備またはカスタムフィクスチャの初期化で失敗します。',
    cause:
      'テスト対象外の前提準備に失敗した、または `test.extend()` のフィクスチャが `use()` を 1 回ちょうど呼ばずに終了しました。',
    fix: 'フィクスチャ関数内で必ず `await use(value)` を 1 回だけ呼び、後始末は `try / finally` で保護します。',
    chapterSlug: '04-test-structure',
    chapterLabel: '第 04 章 テストの構造',
  },
  {
    code: 'POLICY_DENIED',
    category: 'config',
    symptom: '遷移や入力欄の操作がセキュリティポリシーにより拒否されます。',
    cause:
      '`http:` / `https:` 以外のスキームへの遷移、不正な URL、secure field（パスワード欄など）の値の読み取り、パスワード欄以外へのパスワード入力などを試みました。',
    fix: 'エラーメッセージの拒否理由を確認し、公式 Security リファレンスの Policy denials の表で該当するケースを避けます。secure field は値ではなく操作の結果を検証します。',
    chapterSlug: '09-authentication',
    chapterLabel: '第 09 章 認証と秘密情報',
  },
  {
    code: 'REPLAY_STALE',
    category: 'config',
    symptom:
      '`--strict-cache`（または config の `cache.strict`）有効時にキャッシュリプレイが失敗し、モデル呼び出しなしで終了コード 2 で終わります。再試行はされません。',
    cause:
      'UI 変更による対象要素の消失・曖昧化、ビューポート変更などで既存の記録がリプレイできなくなりました。または、記録が見つからないステップについて、同じステップの記録が別の鍵で残っています（e2e の更新、プロジェクト ID やアプリの識別、agent の context の変更で鍵が変わっています）。新しい指示や `params` に変えたステップは一度も記録されていない扱いになり、このエラーにはならずライブで実行されます。',
    fix: '`--strict-cache` を外し、config が `cache.strict` を設定していればそれも外して、`read-write` モードで再実行し、更新されたキャッシュファイルをコミットします。別の鍵で残った古い記録は、何も再生しないなら削除します。',
    chapterSlug: '07-replay-cache',
    chapterLabel: '第 07 章 リプレイキャッシュ',
  },
  {
    code: 'INVALID_SERVICE_VALUE',
    category: 'config',
    symptom:
      '実行の開始時に、service の名前と値の場所を示すメッセージ（例: `yielded an instance of Inbox at inbox`）とともに終了コード 2 で止まり、テストは 1 件も走りません。',
    cause:
      'service が `yield` した値がプレーンなオブジェクトではない、テストへコピーできない値（独自クラスのインスタンスなど）を含む、または `Map` や `Set` の中に関数を含んでいます。データだけを持つクラスのインスタンスは型検査を通るため、実行して初めて分かります。',
    fix: 'テストが使うデータと関数をプレーンなオブジェクトに入れ直して `yield` します。`this` に頼るメソッドは `() => inbox.sent()` のようにアロー関数で包みます。',
    chapterSlug: '15-services',
    chapterLabel: '第 15 章 外部サービス連携（services）',
  },
  {
    code: 'RUNNER_NOT_INSTALLED',
    category: 'config',
    symptom:
      '`e2e` を導入していない環境で、`@e2e-dev/web` などのルートから読み込んだ `test`・`describe`・フックを呼ぶと失敗します。',
    cause:
      '`@e2e-dev/core` だけの単体プロジェクトで、エンジンファクトリ用の `/engine` サブパスではなくランナー前提のルートエントリからテスト API を呼び出しました。',
    fix: '単体自動化スクリプトでは `@e2e-dev/web/engine` のように `/engine` サブパスからエンジンを読み込みます。テストを書く場合は `e2e` パッケージを導入します。',
    chapterSlug: '16-core-and-multi-session',
    chapterLabel: '第 16 章 マルチセッションと単体自動化（@e2e-dev/core）',
  },
  {
    code: 'SESSION_MISMATCH',
    category: 'config',
    symptom:
      '保存済みセッションまたは `@e2e-dev/core` の `SessionState` を復元するタイミングで不一致エラーになり、例外または終了コード 2 で失敗します。',
    cause:
      '保存時とは異なる実行・ターゲット・エンジン・プラットフォーム・アプリ（`app.identity` と環境区分）で復元しようとした、または `@e2e-dev/core` で別のエンジン・プラットフォーム・アプリ（あるいはローカルの `test` と公開 URL の `production` をまたいだホスト）へ `SessionState` を渡しました。',
    fix: '保存時と同じ実行・ターゲット・エンジン・プラットフォーム・アプリ（単体実行では同じ条件のホスト）で復元します。同じ環境区分の中でベースパスやポートが変わる場合は、保存側と復元側の双方で同じ `app.identity` を指定します。なお、`app.identity` は e2e の状態照合にのみ効き cookie ドメインやストレージのオリジンは書き換えないため、ホスト名が変わる構成（`127.0.0.1` と `localhost` など）では復元先で認証状態を検証し、必要ならサインインし直します。ローカル（`test`）と公開 URL（`production`）の間では環境区分が異なり `app.identity` を揃えても `newSession({ state })` で復元できないため、保存状態を引き継がず新規セッションでサインインし直します。',
    chapterSlug: '16-core-and-multi-session',
    chapterLabel: '第 16 章 マルチセッションと単体自動化（@e2e-dev/core）',
  },
  {
    code: 'SESSION_INVALID',
    category: 'config',
    symptom:
      '保存済みセッションの復元または `SessionState.import()` で暗号データの復号・検証（認証タグ照合）ができず、例外または終了コード 2 で失敗します。',
    cause:
      '別の 32 バイト鍵で復号しようとした、暗号化ファイルが破損または改ざんされている、あるいは `SessionState` の `export()` が書き出した `session-state-1` 形式のバイト列ではありません。',
    fix: '`export` 時と同じ 32 バイト鍵と完全なバイト列を渡します。ファイルが破損している場合はサインインし直して状態を保存し直します。',
    chapterSlug: '16-core-and-multi-session',
    chapterLabel: '第 16 章 マルチセッションと単体自動化（@e2e-dev/core）',
  },
  {
    code: 'INVALID_LOCATOR',
    category: 'locator',
    symptom:
      'ロケータ生成または要素探索時にセレクタ構文エラーで即座に失敗します。',
    cause:
      '不正な CSS セレクタ、`xpath=` や `text=/(/` などの構文誤り、またはロケータ引数バリデーション違反があります。',
    fix: 'ロール・ラベルベースのロケータ（`screen.getByRole` / `screen.getByLabel`）を優先し、セレクタ構文の括弧や引用符を確認します。',
    chapterSlug: '02-locators',
    chapterLabel: '第 02 章 ロケータ',
  },
  {
    code: 'INVALID_ARGUMENT',
    category: 'locator',
    symptom:
      '`tap` などの操作や API の呼び出しが、引数の検証で拒否されて失敗します。',
    cause:
      'テストコードが渡した引数を受け付けられませんでした（`tap({ force: true })` のような未知のオプションなど）。',
    fix: 'エラーメッセージが示す引数を、リファレンスどおりの形に直します。ロケータの引数の誤りは `INVALID_LOCATOR` になります。',
    chapterSlug: '02-locators',
    chapterLabel: '第 02 章 ロケータ',
  },
  {
    code: 'LOCATOR_NOT_FOUND',
    category: 'locator',
    symptom: '待機期限までに条件に一致する画面要素が見つからず失敗します。',
    cause:
      'ラベルやロール名の不一致、要素がまだ描画されていない、または画面遷移前の DOM を参照しています。',
    fix: 'トレースや `--step` で実際のアクセシビリティツリーを確認し、役割・名前・フィルタ条件を実画面に合わせます。',
    chapterSlug: '02-locators',
    chapterLabel: '第 02 章 ロケータ',
  },
  {
    code: 'LOCATOR_AMBIGUOUS',
    category: 'locator',
    symptom:
      '単一要素に対するクリックや入力で、ポーリングせず即座に複数一致エラーになります。',
    cause:
      '同じロールやテキストを持つ要素が画面上に 2 件以上存在し、ロケータが一意に絞れていません。',
    fix: '親ロケータからのチェーン（`list.getByRole(...)`）や `.filter({ hasText })`、アクセシブルネームの明示で対象を 1 要素に絞り込みます。',
    chapterSlug: '02-locators',
    chapterLabel: '第 02 章 ロケータ',
  },
  {
    code: 'ASSERTION_FAILED',
    category: 'locator',
    symptom:
      '`expect(...)` の検証または `agent.assert(...)` が期待と一致せず失敗します。',
    cause:
      '表示文言・状態・ステータスコード（`toBeOK()` 等）が期待値と異なる、またはアプリ側に不具合があります。',
    fix: 'エラー詳細の expected / observed とスクリーンショットを確認し、アプリ不具合かテスト期待値かを切り分けます。',
    chapterSlug: '03-expect',
    chapterLabel: '第 03 章 expect',
  },
  {
    code: 'ACTION_FAILED',
    category: 'locator',
    symptom:
      'クリック・入力・状態取得、または `request` 呼び出しが実行できず失敗します。',
    cause:
      '要素が無効化・重なりで操作不能、`inputValue()` / `isChecked()` を非対応要素へ呼んだ、または API リクエストがネットワーク失敗しました。',
    fix: '操作前の前提状態が整っているか `locator.waitFor()` や `trace.md` で確認し、API テストでは対象サーバーの稼働状況と URL を確認します。',
    chapterSlug: '02-locators',
    chapterLabel: '第 02 章 ロケータ',
  },
  {
    code: 'EVALUATE_FAILED',
    category: 'locator',
    symptom:
      '`browser.evaluate` やページ内スクリプト実行時にエラーが発生します。',
    cause:
      'ページ内で実行した関数が例外を投げた、またはページ側コードが標準組み込みオブジェクトを上書きしました。',
    fix: '評価関数の引数・戻り値がシリアライズ可能か確認し、ページ側のコンソールエラーとスタックトレースを調べます。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'MODEL_UNAVAILABLE',
    category: 'agent',
    symptom:
      'ビルトイン agent の `model` 未設定（`agent` フィクスチャ初回取得時）、GitHub Copilot の未提供モデル（初回のモデル呼び出し時）、および `e2e explore` でのモデル・判定手段不足（探索開始前）では、実行全体が終了コード 2 で止まります。一方、ビルトイン agent で `ai` パッケージが無い場合（設定から直接 `import` していれば `CONFIG_LOAD_FAILED`、直接 `import` しない構成では初回のライブモデル呼び出し時）はそのテストが失敗して終了コード 2 で終わります。`model` も判定手段も持たないカスタム executor でも、`act` と `assert` は動き、`waitFor` / `extract` の初回呼び出しでそのテストが失敗して終了コード 2 で終わります。',
    cause:
      'ビルトイン agent を使うのに `ai` パッケージが入っていない、`agents.<name>.model` が未設定（`executor` の無いエントリ、または `e2e explore` で executor の `extend` メソッドが無いときに代わりに動くビルトイン agent）、GitHub Copilot が指定したモデルをこのアカウントに提供していない、またはカスタム executor に `answer` が無く、エントリにも executor にも `judge` と `model` が無い、のいずれかです。`@e2e-dev/acp` の `claudeCode()` / `codex()` は自分で答える機能（`answer`）と探索用の拡張（`extend`）を持つため、`executor` だけの設定では起きません。',
    fix: 'ビルトイン agent なら `ai` パッケージ（プロバイダを問わず必須）を導入して `agents.<name>.model` を設定し、GitHub Copilot ならプランが提供するモデル ID に替えます。カスタム executor なら、同じエントリに `judge` か `model` を足すか、executor に `answer` を実装します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'MODEL_PROVIDER_FAILED',
    category: 'agent',
    symptom:
      'AI モデル呼び出しが通信失敗・認証失敗・120 秒無応答などで失敗します。',
    cause:
      'プロバイダの API キー環境変数が未設定または無効、レート制限超過、5xx 障害、あるいはモデル応答が 120 秒を超えました。',
    fix: 'エラーに示された API キー環境変数（例: `AI_GATEWAY_API_KEY`）とプロバイダ稼働状況を確認し、`npx e2e doctor --check-model` を実行します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'MODEL_REFUSED',
    category: 'agent',
    symptom:
      'モデルがコンテンツフィルタ等で応答を拒否しステップが中断されます。',
    cause:
      'プロンプト文面や画面内容がモデル側の安全ポリシーに抵触し、`content-filter` で終了しました。',
    fix: '指示文をより具体的かつ中立な操作手順へ言い換えるか、決定論的ロケータ操作へ置き換えます。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'MODEL_OUTPUT_INVALID',
    category: 'agent',
    symptom: '`agent.extract` や判定などの構造化出力が検証エラーで失敗します。',
    cause:
      '自動修復リトライを使い切っても、モデルの出力が期待する形（指定したスキーマや判定の出力形式）に合致しませんでした。',
    fix: 'スキーマの項目名・説明を明確にし、1 ステップで抽出する項目を小さく分割します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'CONTEXT_OVERFLOW',
    category: 'agent',
    symptom: 'エージェントステップ実行中にコンテキスト長超過で失敗します。',
    cause:
      'ページの観測データと操作履歴がモデルのコンテキストウィンドウ上限を超えました。',
    fix: '`agents.<name>.maxObservationBytes` を下げるか、長い指示を複数の短いステップへ分割します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'ASSERTION_INCONCLUSIVE',
    category: 'agent',
    symptom:
      '`agent.assert` または `agent.extract` が判定不能として失敗します。',
    cause:
      '対象領域が画面外・読み込み中・情報不足で、モデルが真偽や値を断定できませんでした。',
    fix: '先に `locator.waitFor()` などで描画完了を待ってから呼び出し、視覚確認が必要なら `vision` 設定を見直します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'UNSUPPORTED_CAPABILITY',
    category: 'agent',
    symptom:
      'そのテストが失敗し、実行は終了コード 2 で終わります。エンジンや executor が持たない機能を使った呼び出しで起きます。`e2e run --device` で `web()` のターゲットだけを選んだときや、macOS 以外で `desktop()` のターゲットを含めたときは、テストが始まる前に止まります。',
    cause:
      '`agent.assert` に `vision` を渡したが executor が `vision: true` を宣言していない場合や、エンジンが宣言していない機能（スクリーンショット、状態の復元など）を使った場合です。`@e2e-dev/acp` の `claudeCode()` / `codex()` は `vision` を宣言しないので、`agent.assert` の `vision` は値によらずこのエラーになります。',
    fix: '`claudeCode()` / `codex()` では `agent.assert` から `vision` を外します。エンジンの機能なら、メッセージが挙げる機能を持つエンジンで実行するか、その呼び出しを外します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'STEP_BUDGET_EXHAUSTED',
    category: 'agent',
    symptom:
      'エージェントステップが結論に至る前に回数上限へ到達して失敗します。',
    cause:
      '指示範囲が広すぎる、画面遷移がループしている、または `maxModelCalls`（モデル呼び出し回数）や `maxSteps`（操作ステップ数）の上限が小さすぎます。',
    fix: 'トレースでループ箇所を確認し、指示を小さな 1 ゴールへ分けるか、前提の画面遷移・データ準備を先に済ませてエージェントの担当範囲を絞ります。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'STEP_TIMEOUT',
    category: 'agent',
    symptom:
      '単一のエージェントステップまたは待機処理がタイムアウトで終了します。',
    cause: 'アプリの応答遅延や条件未達のままステップ制限時間を使い切りました。',
    fix: '最後の判定内容（`error.explanation`）とトレースを確認し、前提状態の待機不足やアプリの遅延を解消します。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'STEP_NO_CONCLUSION',
    category: 'agent',
    symptom: 'エージェントが全ターンを消化しても完了判断を返せず失敗します。',
    cause: '完了条件が曖昧で、モデルが目標達成を判断できませんでした。',
    fix: '指示文に達成後の明確な画面状態（表示文言や遷移先）を書き添えます。',
    chapterSlug: '06-agent-steps',
    chapterLabel: '第 06 章 agent ステップ',
  },
  {
    code: 'SEED_DATA_MISSING',
    category: 'agent',
    symptom:
      'エージェントステップが前提データの不足を理由に止まり、終了コード 2 で失敗します。',
    cause:
      'ステップが前提とするデータ（操作対象の項目など）が環境に存在しないと、エージェントが判断しました。',
    fix: 'ゴールの前提となるデータを先に作ります（`screen` や API で追加する、シードを用意する）。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'AUTOMATION_UNSUPPORTED',
    category: 'agent',
    symptom:
      'エージェントステップが、操作できないことを理由に止まって失敗します。',
    cause:
      'ステップに必要な操作（デバイス上の右クリックなど）を、利用できるツールでは実行できません。',
    fix: 'その操作を必要としないゴールに分けるか、該当部分を `screen` の決定論的な操作で書きます。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'STEP_NOT_AWAITED',
    category: 'runtime',
    symptom:
      'テスト本体やフックの終了時に、未待機ステップの検出エラーで失敗します。メッセージには、呼び出しを始めたテスト本体やフック（`beforeEach` / `afterEach`）、フィクスチャの準備・片付けのどれかが示されます。',
    cause:
      '`locator.tap()` や `screen.getByRole(...).tap()`、`test.step()`、`expect.poll()`、`toPass()`、`@e2e-dev/core` の `launch()` や `host.newSession()` などの非同期呼び出しに `await` を付け忘れています。テストスコープのフィクスチャで `use()` を `test.step()` の中で呼んだ場合も、`use()` の間ステップが終わらず、テスト本体が終わった時点でまだ動いているため、このエラーになります。',
    fix: 'エラー行に示された呼び出しへ `await` を追加し、すべてのステップやホスト起動が完了してからテストを抜けるようにします。フィクスチャでは準備と片付けを別々のステップにし、`use()` はステップの外で呼びます。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'TEST_TIMEOUT',
    category: 'runtime',
    symptom:
      'テスト 1 件の総実行時間が制限時間（`timeout`）を超え、テストの状態が `timed-out` になって失敗します。そのとき実行中だったステップは打ち切られ、状態が `cancelled`、コードが `CANCELLED` になります。',
    cause:
      'テストの `timeout` が、テストの中の待ち（ページの表示を待つ `expect` など）より短いか、遅い処理や来ない状態を待ち続けてテスト全体の制限時間を超えました。',
    fix: '`trace.md` の `Look at:` の行と、Steps で `CANCELLED` になったステップから、どこで待っていたかを特定します。待ちが正当なら `timeout` オプション、`test.setTimeout(ms)`、`test.slow()` で延ばし、来ない状態を待っていたなら期待を直します。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'PAUSE_UNAVAILABLE',
    category: 'runtime',
    symptom: 'CI 実行中に `screen.pause()` の呼び出し行で失敗します。',
    cause:
      '`CI` 環境変数が有効な環境では対話的に再開できないため `screen.pause()` が禁止されています。',
    fix: 'デバッグ用の `screen.pause()` をテストコードから削除して再実行します。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'RUNNER_BUSY',
    category: 'runtime',
    symptom:
      '別の実行と重なり、`e2e/runner` の `run()` などは結果を返さずに例外を投げます。ターミナルなしで `e2e run --step` を始めたとき、同じディレクトリで別の実行が `--step` で操作中だと、後の方が終了コード 2 で終わります（ターミナルで始めた場合はキー操作が使え、この失敗にはなりません）。',
    cause:
      '同じプロセスで実行や探索を重ねた（`await` せずに次の `run()` を呼んだなど）、開いたままの host がある、または、ターミナルなしで `--step` を始めたり、ターミナルなしの実行が `screen.pause()` に達したりしたときに、同じディレクトリで別の実行が `--step` で操作中でした。中断された実行がロックファイルを残した場合も起きます。',
    fix: '`run()` と `explore()` は `await` して 1 つずつ呼び、開いた host は閉じます。`--step` の実行は `e2e run --step stop` で終えるか、後の実行をターミナルで始めます。ロックファイルが残っていれば、メッセージが示すファイルを消します。',
    chapterSlug: 'a1-appendix-tools-and-settings',
    chapterLabel: '付録 A プロジェクトツール、設定、runner API、エコシステム',
  },
  {
    code: 'APP_NOT_OPEN',
    category: 'runtime',
    symptom:
      '画面操作や要素検索を実行した瞬間にアプリ未起動状態として失敗します。',
    cause: '`await app.open()` を呼ぶ前に `screen` や `agent` を操作しました。',
    fix: 'テスト先頭または `beforeEach` / フィクスチャ内で `await app.open()` を実行してから操作します。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'CANCELLED',
    category: 'runtime',
    symptom:
      'テスト中のステップ、MCP セッション、ランナー操作が、シグナル以外の理由で途中で打ち切られます。テストの中では、そのステップの状態が `cancelled` になります。',
    cause:
      'テストが制限時間を超え、そのとき実行中だったステップ（`expect` の待機、`test.step()`、`request` の呼び出しなど）が打ち切られました。この場合、テスト自体は `TEST_TIMEOUT` で失敗します。MCP では、クライアント側のキャンセル、接続切断、サーバー停止で `open_session` が中断されました。`@e2e-dev/core` では、`AbortSignal` で中断されたか、閉じたセッションを操作しました。',
    fix: 'テストの中で出たときは、テスト自体のエラー（`TEST_TIMEOUT` など）を先に直します。`CANCELLED` のステップは、どこで待っていたかの手がかりです。MCP では、クライアントの接続状態やタイムアウト設定を確認し、必要に応じてセッションを開き直します。`@e2e-dev/core` で中断を想定する操作では `isE2EError` で `CANCELLED` を分岐し、`AbortSignal.timeout()` の上限や `session.close()` の順序を見直します。取得後の操作中に中断されたうえで処理を続ける場合は、`newSession` 側の `signal` 中断なら `await session.close()` の後に同じホストで開き直し、`launch` 側の `signal` 中断ならホストごと閉じて `launch()` し直します。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'INTERRUPTED',
    category: 'runtime',
    symptom:
      'テストスイート全体が途中で中断され、終了コード 130 または 1 で終了します。',
    cause:
      'Ctrl+C や CI からの停止シグナルを受けた、あるいは `--max-failures` / `--max-duration` の上限に達しました。',
    fix: '途中までのレポートを確認し、意図した上限到達であれば先行する失敗原因を修正して再実行します。',
    chapterSlug: '12-ci-and-reporters',
    chapterLabel: '第 12 章 CI とレポーター',
  },
  {
    code: 'UNHANDLED_REJECTION',
    category: 'runtime',
    symptom:
      '捕捉されない Promise rejection が発生し、テスト失敗またはランナーエラーになります。',
    cause:
      'バックグラウンドで開始した非同期処理やタイマー内で reject が処理されないまま残っています。',
    fix: 'すべての Promise を `await` または適切に `catch` し、テスト終了前に未完了の非同期処理を残さないようにします。',
    chapterSlug: '08-debugging',
    chapterLabel: '第 08 章 デバッグ',
  },
  {
    code: 'WORKER_CRASH',
    category: 'runtime',
    symptom:
      'テスト実行中にワーカープロセスが突然終了し、後続テストがスキップされます。',
    cause:
      'メモリ不足、ネイティブ拡張のクラッシュ、またはテスト開始前の未捕捉例外でワーカーが落ちました。',
    fix: '直前のテストログとメモリ使用量を確認し、並列数（`workers`）を下げて再現箇所を特定します。',
    chapterSlug: '12-ci-and-reporters',
    chapterLabel: '第 12 章 CI とレポーター',
  },
  {
    code: 'REPORT_WRITE_FAILED',
    category: 'runtime',
    symptom:
      'テスト完了後の `report.json` や `ai-trace.json` の書き出しに失敗します。',
    cause:
      '出力先ディレクトリの書き込み権限不足、ディスク容量不足、または不正な出力パスが指定されています。',
    fix: '出力ディレクトリの権限と空き容量を確認し、書き込み可能なパスを指定します。',
    chapterSlug: '12-ci-and-reporters',
    chapterLabel: '第 12 章 CI とレポーター',
  },
  {
    code: 'SERVICE_STOP_FAILED',
    category: 'runtime',
    symptom:
      'テストは通ったのに、最後に `SERVICE_STOP_FAILED (cleanup)` と、`service "<名前>"` で始まるエラー（`failed to stop: <原因>`、`didn\'t stop within <秒数> seconds` など）が表示され、終了コード 3 で終わります。',
    cause:
      'service の `yield` の後の後始末が例外を投げた、2 回目の `yield` をした、または `shutdownTimeout`（既定 10 秒）以内に終わりませんでした。',
    fix: '後始末の処理のエラーを直します。止めるのに時間がかかる依存なら `defineService` の `shutdownTimeout` を延ばします。',
    chapterSlug: '15-services',
    chapterLabel: '第 15 章 外部サービス連携（services）',
  },
  {
    code: 'WORKER_PROTOCOL',
    category: 'runtime',
    symptom:
      'エンジンやホスト・セッションの制御規約に違反し、例外または終了コード 3 で失敗します。',
    cause:
      '`@e2e-dev/core` で別のホストが所有中のエンジンインスタンスを再度 `launch()` に渡した、開いているセッションを閉じないまま同じホストで `host.newSession()` を呼んだ、または閉じたホストで `host.newSession()` を呼びました。ランナーの `openHost` やワーカー通信で試行が重なった場合も起きます。',
    fix: '`launch(web(), ...)` のように毎回新しいエンジンインスタンスを渡し、同じホストで次のセッションを開く前に `await session.close()` を呼びます。並列にセッションを開く場合は別のホストを `launch()` します。',
    chapterSlug: '16-core-and-multi-session',
    chapterLabel: '第 16 章 マルチセッションと単体自動化（@e2e-dev/core）',
  },
];

export function filterErrorEntries(
  entries: readonly ErrorEntry[],
  query: string,
  category: ErrorCategory | 'all',
): ErrorEntry[] {
  const normalizedQuery = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (category !== 'all' && entry.category !== category) {
      return false;
    }
    return (
      entry.code.toLowerCase().includes(normalizedQuery) ||
      entry.symptom.toLowerCase().includes(normalizedQuery) ||
      entry.cause.toLowerCase().includes(normalizedQuery) ||
      entry.fix.toLowerCase().includes(normalizedQuery)
    );
  });
}
