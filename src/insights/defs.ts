// Insights scenarios: text, reading rules, fix steps, views and quizzes, shared by the server (recording)
// and the browser (drawing). Each scenario really happens in the learner's workspace: the app creates the tables,
// runs a workload, causes the problem, and samples the statistics views every second / every 10 seconds.
// Based on the "DBA Lab" mock (work/source/mock/dba_lab_stats_mock.html).

export type T = { en: string; ja: string };
export type ScenarioId = "lock" | "idle" | "cache" | "temp" | "seq" | "ckpt";
export type Phase = "diag" | "act" | "after" | "prevent";

export type Quiz = { q: T; c: T[]; a: number; e: T };

export type ScenarioDef = {
  id: ScenarioId;
  title: T;
  sub: T;
  story: T;
  // [column, normal, in this scenario, meaning, signal key that lights the row]
  reading: [string, T, T, T, string][];
  // the "act" step is executed by the app; its label goes on the button
  fix: { phase: Phase; text: T; action?: T }[];
  // wait events this scenario is about: [type, event, meaning]
  waits: [string, string, T][];
  focusTitle: T;
  focusSrc: string;
  views: { name: string; sql: string }[]; // {schema}, {ws} and {role} are filled in by the server
  quiz: Quiz[];
  instanceWide?: T; // shown when the scenario also affects other users of the instance
};

const t = (en: string, ja: string): T => ({ en, ja });

export const SCENARIOS: ScenarioDef[] = [
  // ─────────────────────────────── lock
  {
    id: "lock",
    title: t("Row lock contention", "行ロック競合"),
    sub: t("updates pile up, TPS drops", "更新が詰まって TPS が落ちる"),
    story: t(
      "8 sessions update account balances. At 0:30 one session UPDATEs id = 42 and never commits. If you do nothing, an administrator terminates it at 3:20.",
      "8 つのセッションが口座残高を更新し続けます。0:30 に 1 つのセッションが id = 42 を UPDATE したまま、コミットせずに放置します。何もしなければ 3:20 に管理者がそのセッションを終了させます。",
    ),
    reading: [
      ["wait_event_type / wait_event", t("mostly empty (CPU) or IO", "ほぼ空（CPU）か IO"), t("one Lock / transactionid, many tuple", "Lock / transactionid が 1 つ、tuple が多数"), t("Row lock waits. They wait for the transaction that updated the row, not for the row itself.", "行ロック待ち。待っている相手は「行」ではなく「その行を更新したトランザクション」"), "waiters"],
      ["state", t("active and idle", "active と idle"), t("idle in transaction for minutes", "idle in transaction が数分続く"), t("BEGIN and then nothing. The locks it holds are not released.", "BEGIN したまま何もしていない。持っているロックは離さない"), "idleTx"],
      ["pg_locks.granted", t("almost all t", "ほぼすべて t"), t("ShareLock on transactionid is f", "ShareLock on transactionid が f"), t("The waiter wants the xid of the idle transaction to end.", "待っている側は、放置されたトランザクションの xid の終了を待っている"), "notGranted"],
    ],
    fix: [
      { phase: "diag", text: t("Follow pg_blocking_pids() to the root. The root is idle in transaction.", "pg_blocking_pids() で根元をたどる。根元は idle in transaction") },
      { phase: "act", text: t("After checking the application side, SELECT pg_terminate_backend(<root pid>)", "アプリ側の原因を確認したうえで SELECT pg_terminate_backend(<根元の pid>)"), action: t("Terminate the root session", "根元のセッションを終了させる") },
      { phase: "after", text: t("The waiters all proceed at once and the Lock area disappears. pg_locks shows no waiting rows.", "待っていたセッションが一斉に進み、Lock の山が消える。pg_locks に待ちの行がなくなる") },
      { phase: "prevent", text: t("idle_in_transaction_session_timeout for the application, lock_timeout for the waiters", "再発防止に idle_in_transaction_session_timeout、待つ側には lock_timeout を設定") },
      { phase: "prevent", text: t("Update rows in a consistent order and keep transactions short", "更新順序をそろえる・トランザクションを短くする") },
    ],
    waits: [
      ["Lock", "transactionid", t("Waiting for the transaction that updated the row to end. Only the first waiter.", "他のトランザクションが更新した行の確定（コミットかロールバック）を待っている。先頭の 1 人だけ")],
      ["Lock", "tuple", t("Second and later waiters on the same row, queued behind the first one.", "同じ行を待つ 2 番目以降の待機者。先頭の待機者が持つ行ロックを待つ")],
      ["Client", "ClientRead", t("The culprit, idle in transaction. Not active, so it is not in the chart.", "idle in transaction の犯人はここ。active ではないのでグラフには出ない")],
    ],
    focusTitle: t("Blocking tree", "ブロッキングツリー"),
    focusSrc: "pg_blocking_pids(pid)",
    views: [
      {
        name: "pg_locks",
        sql: `SELECT l.pid, l.locktype, l.relation::regclass AS relation, l.transactionid, l.mode, l.granted
FROM pg_locks l JOIN pg_stat_activity a USING (pid)
WHERE a.application_name LIKE 'pls:{ws}:%' AND l.locktype IN ('transactionid', 'tuple')
ORDER BY l.granted DESC, l.pid;`,
      },
    ],
    quiz: [
      {
        q: t("A session in pg_stat_activity is active with wait_event_type Lock and wait_event transactionid. What is the best explanation?", "pg_stat_activity で wait_event_type が Lock、wait_event が transactionid の active なセッションがある。最も適切な説明はどれか。"),
        c: [t("It waits for a table-level lock (LOCK TABLE etc.)", "テーブル単位のロック（LOCK TABLE など）を待っている"), t("It waits for another transaction that updated the row to end", "他のトランザクションが更新した行について、そのトランザクションの終了を待っている"), t("It waits for a WAL write to finish", "WAL の書き込みが終わるのを待っている"), t("It waits for an anti-wraparound VACUUM", "トランザクション ID の周回（wraparound）防止の VACUUM を待っている")],
        a: 1,
        e: t("A transaction that updated a row holds an ExclusiveLock on its own xid. A session that wants the same row requests a ShareLock on that xid and waits, so wait_event is transactionid. A table lock would be relation; WAL would be LWLock:WALWrite or IO:WALSync.", "行を更新したトランザクションは自分の xid に ExclusiveLock を持ちます。同じ行を更新しようとした側はその xid に ShareLock を要求して待つため、wait_event は transactionid になります。テーブル単位なら relation、WAL なら LWLock:WALWrite や IO:WALSync です。"),
      },
      {
        q: t("Which is best for finding the session at the root of a lock wait?", "ロック待ちの根元にいるセッションを調べるのに最も適したものはどれか。"),
        c: [t("pg_blocking_pids(pid)", "pg_blocking_pids(pid)"), t("pg_backend_pid()", "pg_backend_pid()"), t("pg_cancel_backend(pid)", "pg_cancel_backend(pid)"), t("pg_stat_reset()", "pg_stat_reset()")],
        a: 0,
        e: t("pg_blocking_pids returns the pids that block the given pid. pg_cancel_backend only cancels the running query, so it does nothing to an idle-in-transaction root; pg_terminate_backend ends the session.", "pg_blocking_pids は、指定した pid のロック取得を妨げているセッションの pid を配列で返します。pg_cancel_backend は実行中のクエリを取り消すだけなので、idle in transaction の根元には効きません。終了させるなら pg_terminate_backend です。"),
      },
      {
        q: t("Which parameter ends sessions that stay idle in transaction for too long?", "idle in transaction のまま一定時間が過ぎたセッションを自動で終了させるパラメータはどれか。"),
        c: [t("statement_timeout", "statement_timeout"), t("lock_timeout", "lock_timeout"), t("idle_in_transaction_session_timeout", "idle_in_transaction_session_timeout"), t("idle_session_timeout", "idle_session_timeout")],
        a: 2,
        e: t("statement_timeout limits one statement, lock_timeout the wait for a lock. idle_session_timeout (PostgreSQL 14+) applies to sessions idle outside a transaction.", "statement_timeout は 1 文の実行時間、lock_timeout はロック取得の待ち時間の上限です。idle_session_timeout（PostgreSQL 14 以降）はトランザクションの外でアイドルなセッションが対象です。"),
      },
      {
        q: t("What does a row with granted = f in pg_locks mean?", "pg_locks で granted が f の行が示すものはどれか。"),
        c: [t("The lock is requested and not yet acquired", "ロックを要求して、まだ取得できずに待っている"), t("Acquiring the lock failed with an error", "ロックの取得に失敗してエラーになった"), t("The lock was just released", "ロックが解放された直後である"), t("It was detected as a deadlock", "デッドロックとして検出された")],
        a: 0,
        e: t("granted = f means requested and waiting; the waiter shows wait_event_type Lock in pg_stat_activity. Deadlocks are detected after deadlock_timeout, one side errors out and pg_stat_database.deadlocks counts it.", "granted = f は要求中で未取得の状態です。待っている側の pg_stat_activity では wait_event_type が Lock になります。デッドロックは deadlock_timeout 後に検出されて片方がエラーになり、pg_stat_database.deadlocks に数えられます。"),
      },
    ],
  },
  // ─────────────────────────────── idle
  {
    id: "idle",
    title: t("VACUUM does not work", "VACUUM が効かない"),
    sub: t("a forgotten transaction bloats tables", "放置トランザクションで膨張"),
    story: t(
      "An order application keeps updating ins_orders, and VACUUM runs every 30 seconds. At 0:30 a report opens a REPEATABLE READ transaction and leaves it open. Wait events stay calm, yet the table keeps growing.",
      "注文アプリが ins_orders を更新し続け、VACUUM が 30 秒ごとに動きます。0:30 に集計バッチが REPEATABLE READ でトランザクションを開いたまま放置します。待機イベントは平穏なのに、テーブルは膨らみ続けます。",
    ),
    instanceWide: t("While the forgotten transaction is open, VACUUM cannot remove dead rows anywhere in this database, including other learners' tables. It ends after 5 minutes at the latest.", "放置トランザクションが開いている間は、このデータベース全体（ほかの学習者のテーブルも含む）で VACUUM が dead な行を回収できません。最長でも 5 分で終わります。"),
    reading: [
      ["n_dead_tup", t("drops after each VACUUM", "VACUUM の後に小さく戻る"), t("does not drop although VACUUM runs", "実行されても減らない"), t("Only rows that no transaction can see any more can be removed.", "消せるのは、どのトランザクションからも見えなくなった行だけ"), "deadStuck"],
      ["VACUUM VERBOSE", t("0 are dead but not yet removable", "0 are dead but not yet removable"), t("N are dead but not yet removable", "N are dead but not yet removable"), t("VACUUM runs; it is not stopped. Something keeps the old rows visible.", "VACUUM は動いている。止まっているわけではない。古い行を見える状態に保っている何かがある"), "notRemovable"],
      ["backend_xmin / age()", t("close to the current xid", "現在の xid に近い"), t("stuck far in the past", "ずっと前で止まっている"), t("This snapshot keeps old row versions alive.", "このスナップショットが古い行を見える状態に保っている"), "xminOld"],
    ],
    fix: [
      { phase: "diag", text: t("Find the session with the oldest backend_xmin and check what the batch does", "backend_xmin が古いセッションを特定し、バッチの作りを確認する") },
      { phase: "act", text: t("If needed, SELECT pg_terminate_backend(<pid>)", "必要なら SELECT pg_terminate_backend(<pid>)"), action: t("Terminate the old transaction", "古いトランザクションを終了させる") },
      { phase: "after", text: t("The next VACUUM removes the dead rows: not yet removable becomes 0", "次の VACUUM で n_dead_tup が一気に減る。not yet removable が 0 に") },
      { phase: "prevent", text: t("Set idle_in_transaction_session_timeout", "idle_in_transaction_session_timeout を設定") },
      { phase: "prevent", text: t("Also check other xmin holders: pg_replication_slots, pg_prepared_xacts", "ほかの xmin 保持者（pg_replication_slots、pg_prepared_xacts）も確認する") },
    ],
    waits: [
      ["CPU", "—", t("normal processing", "通常の処理")],
      ["IO", "DataFileRead", t("normal reads", "通常の読み込み")],
      ["Client", "ClientRead", t("idle in transaction is not active, so it never shows up in wait events. This problem cannot be found there.", "idle in transaction は active ではないので待機グラフには現れない。この症状は待機イベントでは見つからない")],
    ],
    focusTitle: t("Tables with the most dead tuples", "デッドタプルの多いテーブル"),
    focusSrc: "pg_stat_user_tables.n_dead_tup",
    views: [
      {
        name: "pg_stat_activity (backend_xmin)",
        sql: `SELECT pid, application_name, state, now() - xact_start AS xact_age,
       backend_xmin, age(backend_xmin) AS xmin_age
FROM pg_stat_activity
WHERE backend_xmin IS NOT NULL AND application_name LIKE 'pls:{ws}:%'
ORDER BY age(backend_xmin) DESC;`,
      },
      {
        name: "pg_stat_user_tables",
        sql: `SELECT relname, n_live_tup, n_dead_tup, last_vacuum, vacuum_count, n_mod_since_analyze
FROM pg_stat_user_tables WHERE schemaname = '{schema}'
ORDER BY n_dead_tup DESC LIMIT 3;`,
      },
      { name: "VACUUM VERBOSE", sql: "VACUUM (VERBOSE) ins_orders;" },
    ],
    quiz: [
      {
        q: t("autovacuum runs every few minutes but n_dead_tup does not go down at all. What should you check first?", "autovacuum は数分おきに実行されているのに、n_dead_tup がまったく減らない。最初に確認すべきものはどれか。"),
        c: [t("the autovacuum_naptime setting", "autovacuum_naptime の設定値"), t("sessions with an old backend_xmin in pg_stat_activity", "pg_stat_activity で backend_xmin が古いセッション"), t("the size of shared_buffers", "shared_buffers の大きさ"), t("num_requested in pg_stat_checkpointer", "pg_stat_checkpointer の num_requested")],
        a: 1,
        e: t("VACUUM cannot remove dead tuples newer than the oldest snapshot (xmin). Old xmins come from long transactions, replication slots, prepared transactions, and standbys with hot_standby_feedback.", "VACUUM は最も古いスナップショット（xmin）より新しいデッドタプルを消せません。古い xmin を持つのは、長いトランザクションのほか、レプリケーションスロット、準備済みトランザクション、hot_standby_feedback を有効にしたスタンバイです。"),
      },
      {
        q: t("VACUUM VERBOSE printed “2410388 are dead but not yet removable”. What is the best explanation?", "VACUUM VERBOSE の出力に「2410388 are dead but not yet removable」と表示された。最も適切な説明はどれか。"),
        c: [t("An index is broken and some rows cannot be deleted", "インデックスが壊れていて削除できない行がある"), t("Some rows are no longer needed but a snapshot may still see them", "不要になったが、まだ参照しうるスナップショットがあるため回収できない行がある"), t("Rows remain in the TOAST table", "TOAST テーブルに残っている行がある"), t("Some rows need FREEZE", "FREEZE が必要な行がある")],
        a: 1,
        e: t("Rows deleted or updated after the oldest xmin may still be visible to someone and are kept. Check the removable cutoff line in the output and how old that XID is.", "削除や更新で不要になった行でも、最も古い xmin より新しいものは、まだ誰かから見える可能性があるため回収されません。出力の removable cutoff と、その XID の古さも確認します。"),
      },
      {
        q: t("Which one does NOT hold back VACUUM with an old xmin?", "VACUUM による回収を妨げる「古い xmin」の持ち主にならないものはどれか。"),
        c: [t("a transaction left open for a long time", "長時間開いたままのトランザクション"), t("a replication slot holding xmin", "xmin を保持しているレプリケーションスロット"), t("a prepared transaction (PREPARE TRANSACTION)", "準備済みトランザクション（PREPARE TRANSACTION）"), t("a role with statement_timeout set", "statement_timeout を設定したロール")],
        a: 3,
        e: t("Check pg_stat_activity.backend_xmin, pg_replication_slots.xmin / catalog_xmin and pg_prepared_xacts. statement_timeout is a setting and holds no xmin.", "確認先は pg_stat_activity.backend_xmin、pg_replication_slots.xmin / catalog_xmin、pg_prepared_xacts です。statement_timeout は設定で、xmin を保持するものではありません。"),
      },
      {
        q: t("Which column shows when autovacuum last ran on a table?", "テーブルの autovacuum がいつ実行されたかを確認できる列はどれか。"),
        c: [t("pg_stat_user_tables.last_autovacuum", "pg_stat_user_tables.last_autovacuum"), t("pg_class.relpages", "pg_class.relpages"), t("pg_stat_activity.xact_start", "pg_stat_activity.xact_start"), t("pg_stat_database.stats_reset", "pg_stat_database.stats_reset")],
        a: 0,
        e: t("last_autovacuum and autovacuum_count give the time and the count. If it runs but n_dead_tup does not drop, suspect an xmin holding it back.", "last_autovacuum と autovacuum_count で実行時刻と回数が分かります。実行されているのに n_dead_tup が減らないなら、回収を妨げている xmin を疑います。"),
      },
    ],
  },
  // ─────────────────────────────── cache
  {
    id: "cache",
    title: t("Does not fit in cache", "キャッシュに乗らない"),
    sub: t("reading a huge table", "巨大テーブルの読み込み"),
    story: t(
      "Order lookups hit a small, hot table. From 0:30 a report reads random pages of ins_events, a table about 1.5 × shared_buffers. The hot pages are pushed out of the cache.",
      "注文の参照は小さなよく使うテーブルに当たっています。0:30 から、shared_buffers の約 1.5 倍の大きさの ins_events を、あちこち読む集計が始まります。よく使うページがキャッシュから追い出されていきます。",
    ),
    instanceWide: t("The report evicts pages from the shared buffers of the whole instance, so other users' queries may slow down during the recording.", "集計はインスタンス全体の共有バッファからページを追い出すので、記録中はほかの利用者の問い合わせも遅くなることがあります。"),
    reading: [
      ["hit_pct (recent)", t("99 % or more", "99 % 以上"), t("drops", "下がる"), t("The cumulative value barely moves; use the difference between snapshots.", "累積値で計算するとほとんど動かず、急変が見えない。差分で見る"), "hitDrop"],
      ["heap_blks_read", t("small", "小さい"), t("ins_events grows by orders of magnitude", "ins_events だけ桁違いに増える"), t("Shows which table takes over the shared buffers.", "どのテーブルが共有バッファを奪っているかが分かる"), "bigReads"],
      ["pg_stat_io.evictions", t("few", "少ない"), t("grows at almost the same pace as reads", "reads とほぼ同じペースで増える"), t("Every read pushes another page out: the cache is not working.", "読むたびに別のページを追い出している。キャッシュが回っていない"), "evictions"],
    ],
    fix: [
      { phase: "diag", text: t("Find the table that takes over the cache with heap_blks_read in pg_statio_user_tables", "pg_statio_user_tables の heap_blks_read で、共有バッファを奪っているテーブルを特定") },
      { phase: "diag", text: t("Find the queries reading it with pg_stat_statements", "そのテーブルを読むクエリを pg_stat_statements で特定") },
      { phase: "act", text: t("Move the report to a separate system (e.g. a Snowflake mirror) so it does not pollute the OLTP cache", "集計の参照先を別のシステム（Snowflake にミラーした側など）へ切り替え、OLTP のキャッシュを汚さない"), action: t("Stop the report here", "ここでの集計を止める") },
      { phase: "after", text: t("Reads of ins_events stop and the hit ratio recovers as the cache warms up again", "ins_events の読み込みが止まり、ヒット率はキャッシュが温まり直すにつれて戻る") },
      { phase: "prevent", text: t("Indexes or partition pruning so the report reads less; otherwise review shared_buffers (instance size)", "期間で絞れるインデックスかパーティションの刈り込み。それでも足りなければ shared_buffers（インスタンスサイズ）を見直す") },
    ],
    waits: [
      ["IO", "DataFileRead", t("Reading a page that is not in shared buffers (from the OS page cache or disk)", "共有バッファにないページを読み込み中（OS のページキャッシュかディスクから）")],
      ["CPU", "—", t("processing the pages read", "読んだページの処理")],
      ["LWLock", "BufferMapping", t("Buffers are replaced so often that the mapping table is contended", "バッファの入れ替えが激しく、割り当て表の取り合いが起きている")],
    ],
    focusTitle: t("Tables read from outside shared buffers", "ディスク読み込みの多いテーブル"),
    focusSrc: "pg_statio_user_tables.heap_blks_read (since the start)",
    views: [
      {
        name: "pg_stat_database",
        sql: `SELECT datname, blks_read, blks_hit,
       round(100.0 * blks_hit / nullif(blks_hit + blks_read, 0), 1) AS hit_pct
FROM pg_stat_database WHERE datname = current_database();`,
      },
      {
        name: "pg_statio_user_tables",
        sql: `SELECT relname, heap_blks_read, heap_blks_hit, idx_blks_read, idx_blks_hit,
       pg_size_pretty(pg_relation_size(relid)) AS size
FROM pg_statio_user_tables WHERE schemaname = '{schema}'
ORDER BY heap_blks_read DESC LIMIT 3;`,
      },
      {
        name: "pg_stat_io",
        sql: `SELECT backend_type, object, context, reads, hits, evictions
FROM pg_stat_io
WHERE backend_type = 'client backend' AND object = 'relation' AND context IN ('normal', 'bulkread');`,
      },
    ],
    quiz: [
      {
        q: t("About the cache hit ratio blks_hit / (blks_hit + blks_read), which is correct?", "blks_hit / (blks_hit + blks_read) で計算するキャッシュヒット率について、正しいものはどれか。"),
        c: [t("blks_read is always a physical disk read", "blks_read はすべて物理ディスクからの読み込みである"), t("blks_read includes reads served by the OS page cache", "blks_read には OS のページキャッシュから返った読み込みも含まれる"), t("pg_stat_database values cover the last minute", "pg_stat_database の値は直近 1 分間の集計である"), t("temporary file reads are included in blks_read", "一時ファイルの読み込みも blks_read に含まれる")],
        a: 1,
        e: t("blks_read counts “not in shared buffers”, including reads the OS page cache served. The values are cumulative since the last reset, so look at differences. Temporary files are counted in temp_files / temp_bytes.", "blks_read は「共有バッファになかった」回数で、OS のページキャッシュで済んだ読み込みも数えます。値は統計リセットからの累積なので、傾向を見るには差分を取ります。一時ファイルは temp_files / temp_bytes で別に数えます。"),
      },
      {
        q: t("Which view (PostgreSQL 16+) shows reads, hits, evictions etc. per backend type, object and context?", "バックエンド種別・対象・コンテキストごとに reads、hits、evictions などを確認できるビュー（PostgreSQL 16 以降）はどれか。"),
        c: [t("pg_stat_io", "pg_stat_io"), t("pg_statio_user_tables", "pg_statio_user_tables"), t("pg_buffercache", "pg_buffercache"), t("pg_stat_bgwriter", "pg_stat_bgwriter")],
        a: 0,
        e: t("pg_stat_io was added in PostgreSQL 16. pg_buffercache is an extension that shows which pages are in shared buffers right now.", "pg_stat_io は PostgreSQL 16 で追加されました。pg_buffercache は拡張機能で、いま共有バッファに載っているページを見るものです。"),
      },
      {
        q: t("Which view shows, per table, whether heap and index reads hit shared buffers?", "テーブルごとに、ヒープとインデックスの読み込みが共有バッファにヒットしたかを確認できるビューはどれか。"),
        c: [t("pg_stat_user_tables", "pg_stat_user_tables"), t("pg_statio_user_tables", "pg_statio_user_tables"), t("pg_stat_user_indexes", "pg_stat_user_indexes"), t("pg_locks", "pg_locks")],
        a: 1,
        e: t("pg_statio_user_tables has heap_blks_read / heap_blks_hit, idx_blks_read / idx_blks_hit and more. pg_stat_user_tables counts scans and rows.", "pg_statio_user_tables には heap_blks_read / heap_blks_hit、idx_blks_read / idx_blks_hit などがあります。pg_stat_user_tables はスキャン回数や行数の統計です。"),
      },
      {
        q: t("The cumulative hit ratio is 97.8 % but the last 10 seconds show 84 %. What is the right reading?", "キャッシュヒット率が累積では 97.8 % だが、直近 10 秒の差分では 84 % だった。正しい解釈はどれか。"),
        c: [t("Reads that do not fit in shared buffers have increased recently", "最近、共有バッファに乗らない読み込みが増えている"), t("The statistics were reset", "統計がリセットされた"), t("The cumulative value is right and the difference is noise", "累積値が正しく、差分は誤差である"), t("shared_buffers is too large", "共有バッファが大きすぎる")],
        a: 0,
        e: t("The cumulative value includes everything since the reset, which dilutes recent changes. Monitor with differences between snapshots.", "累積値は統計リセット以降のすべてを含むため、最近の変化が薄まります。監視はスナップショットの差分で行います。"),
      },
    ],
  },
  // ─────────────────────────────── temp
  {
    id: "temp",
    title: t("Sorts spill to disk", "ソートがディスクへ"),
    sub: t("work_mem too small", "work_mem 不足"),
    story: t(
      "From 0:30 a sales ranking (GROUP BY and ORDER BY over 300,000 rows) runs in 4 parallel sessions with work_mem = 64kB.",
      "0:30 から、売上ランキング（30 万行の GROUP BY と ORDER BY）を 4 並列で回します。work_mem は 64kB です。",
    ),
    reading: [
      ["temp_files / temp_bytes", t("hardly grow", "ほぼ増えない"), t("grow every 10 seconds", "10 秒ごとに増える"), t("Sorts and hashes did not fit in work_mem and used disk.", "ソートやハッシュが work_mem に収まらずディスクを使った"), "tempGrow"],
      ["temp_blks_written", t("0", "0"), t("large only for the ranking", "ランキング系だけ大きい"), t("Tells which query spills.", "どのクエリがあふれているかを特定できる"), "tempStmt"],
      ["Sort Method", t("quicksort  Memory", "quicksort  Memory"), t("external merge  Disk", "external merge  Disk"), t("EXPLAIN ANALYZE confirms it. HashAggregate Batches > 1 means the same.", "EXPLAIN ANALYZE で確定。HashAggregate の Batches > 1 も同じ意味"), "externalSort"],
    ],
    fix: [
      { phase: "diag", text: t("Find the spilling queries by temp_blks_written in pg_stat_statements", "pg_stat_statements の temp_blks_written で、あふれているクエリを特定") },
      { phase: "diag", text: t("Confirm Sort Method: external merge with EXPLAIN (ANALYZE, BUFFERS)", "EXPLAIN (ANALYZE, BUFFERS) で Sort Method: external merge を確認") },
      { phase: "act", text: t("Raise work_mem only for the report sessions (SET work_mem = '64MB')", "集計のセッションだけ work_mem を上げる（SET work_mem = '64MB'）"), action: t("Raise work_mem for the report", "集計の work_mem を上げる") },
      { phase: "after", text: t("temp_bytes stops growing and BufFileWrite / BufFileRead disappear. Sort Method becomes quicksort  Memory.", "temp_bytes の増加が止まり、BufFileWrite / BufFileRead が消える。Sort Method は quicksort  Memory に") },
      { phase: "prevent", text: t("work_mem is used per sort/hash node and per session: raising it instance-wide multiplies memory use. Consider indexes or pre-aggregation too.", "インスタンス全体の work_mem を上げるのは、同時実行数 × ノード数だけメモリを使う点に注意。インデックスや事前集計も検討") },
    ],
    waits: [
      ["IO", "BuffileWrite", t("Writing a temporary file (a sort or hash did not fit in memory)", "一時ファイルへの書き出し（ソートやハッシュがメモリに収まらない）")],
      ["IO", "BuffileRead", t("Reading a temporary file back", "一時ファイルからの読み戻し")],
      ["CPU", "—", t("sorting and aggregating", "ソートと集計の処理")],
    ],
    focusTitle: t("Temporary file bytes per minute", "一時ファイル書き込み（1 分ごと）"),
    focusSrc: "pg_stat_database.temp_bytes (difference)",
    views: [
      { name: "pg_stat_database", sql: `SELECT datname, temp_files, pg_size_pretty(temp_bytes) AS temp_bytes\nFROM pg_stat_database WHERE datname = current_database();` },
      {
        name: "pg_stat_statements",
        sql: `SELECT left(query, 48) AS query, calls, round(mean_exec_time) AS mean_ms, temp_blks_written
FROM pg_stat_statements WHERE userid = '{role}'::regrole
ORDER BY temp_blks_written DESC LIMIT 3;`,
      },
      { name: "EXPLAIN ANALYZE", sql: "EXPLAIN (ANALYZE, BUFFERS) SELECT customer_id, sum(total) FROM ins_sales\nGROUP BY 1 ORDER BY 2 DESC LIMIT 10;" },
    ],
    quiz: [
      {
        q: t("Which statistics show that sorts or hashes did not fit in memory and spilled to disk?", "ソートやハッシュ処理がメモリに収まらず、ディスクにあふれたことを示す統計はどれか。"),
        c: [t("temp_files and temp_bytes in pg_stat_database", "pg_stat_database の temp_files と temp_bytes"), t("blks_read in pg_stat_database", "pg_stat_database の blks_read"), t("deadlocks in pg_stat_database", "pg_stat_database の deadlocks"), t("conflicts in pg_stat_database", "pg_stat_database の conflicts")],
        a: 0,
        e: t("Sorts and hashes beyond work_mem use temporary files, counted in temp_files / temp_bytes. conflicts counts queries cancelled on a standby.", "work_mem を超えたソートやハッシュは一時ファイルを使い、temp_files / temp_bytes に数えられます。conflicts はスタンバイでの競合によるキャンセル数です。"),
      },
      {
        q: t("Which parameter logs queries that create temporary files above a size?", "一定サイズ以上の一時ファイルを作ったクエリとそのサイズを、サーバーログに記録するパラメータはどれか。"),
        c: [t("log_min_duration_statement", "log_min_duration_statement"), t("log_temp_files", "log_temp_files"), t("temp_file_limit", "temp_file_limit"), t("log_statement", "log_statement")],
        a: 1,
        e: t("log_temp_files = 0 logs all of them; a positive value logs files at least that size (kB). temp_file_limit caps temporary files per process and raises an error when exceeded.", "log_temp_files = 0 ですべて、正の値でそのサイズ（kB）以上の一時ファイルを記録します。temp_file_limit はプロセスごとの一時ファイルの上限で、超えるとエラーになります。"),
      },
      {
        q: t("EXPLAIN ANALYZE shows Sort Method: external merge  Disk: 182344kB. What do you consider first?", "EXPLAIN ANALYZE に Sort Method: external merge  Disk: 182344kB と表示された。最初に検討することはどれか。"),
        c: [t("Raise work_mem for that query or role", "そのクエリやロールの work_mem を大きくする"), t("Lower shared_buffers", "shared_buffers を小さくする"), t("Raise maintenance_work_mem", "maintenance_work_mem を大きくする"), t("Raise max_wal_size", "max_wal_size を大きくする")],
        a: 0,
        e: t("Ordinary sorts and hashes use work_mem. maintenance_work_mem is for maintenance such as VACUUM and CREATE INDEX.", "通常のソートとハッシュは work_mem を使います。maintenance_work_mem は VACUUM や CREATE INDEX などの保守処理用です。"),
      },
      {
        q: t("Which is true about work_mem?", "work_mem について正しいものはどれか。"),
        c: [t("It is a limit shared by the whole instance", "インスタンス全体で共有される上限である"), t("Changing it needs a server restart", "変更にはサーバーの再起動が必要である"), t("One query may use it once per sort or hash node", "1 つのクエリでも、ソートやハッシュのノードごとに使われることがある"), t("It sets the maximum temporary file size", "一時ファイルの最大サイズを決める")],
        a: 2,
        e: t("work_mem applies per node (hashes up to hash_mem_multiplier times), so memory use is sessions × nodes. It can be changed with SET or ALTER ROLE without a restart.", "work_mem はノードごと（ハッシュは hash_mem_multiplier 倍まで）に使われるため、同時実行数 × ノード数でメモリを使います。SET や ALTER ROLE で変更でき、再起動は不要です。"),
      },
    ],
  },
  // ─────────────────────────────── seq
  {
    id: "seq",
    title: t("Missing index", "インデックスがない"),
    sub: t("high hit ratio, still slow", "キャッシュ率は高いのに遅い"),
    story: t(
      "A new “order history” screen goes live at 0:30. It searches ins_orders2 (400,000 rows) by customer_id, which has no index. The data fits in shared buffers, so the hit ratio stays high.",
      "0:30 に「顧客の注文履歴」画面が公開されます。ins_orders2（40 万行）を customer_id で検索しますが、インデックスがありません。データは共有バッファに載っているので、キャッシュヒット率は高いままです。",
    ),
    reading: [
      ["rows_per_seq_scan", t("large only for small tables", "小さい表だけ大きい"), t("ins_orders2 equals n_live_tup", "ins_orders2 が n_live_tup とほぼ同じ"), t("Every scan reads the whole table.", "毎回テーブル全体を読んでいる"), "fullScans"],
      ["blks_per_call", t("a few blocks", "数ブロック"), t("thousands of blocks for a few rows", "数行のために数千ブロック"), t("A selective filter but a full read: an index candidate.", "絞り込みは強いのに全件を読んでいる。インデックスの候補"), "fullScans"],
      ["cache hit ratio", t("99 %+", "99 % 台"), t("stays at 99 %+", "99 % 台のまま"), t("A high hit ratio is not health: scanning everything in memory burns CPU.", "キャッシュ率が高い ＝ 健全、ではない。メモリ上の全件走査は CPU を使い切る"), "cpuHigh"],
    ],
    fix: [
      { phase: "diag", text: t("In pg_stat_user_tables find the table where seq_tup_read ÷ seq_scan equals n_live_tup", "pg_stat_user_tables で seq_tup_read ÷ seq_scan が n_live_tup と同じ表を探す") },
      { phase: "diag", text: t("In pg_stat_statements find queries with few rows per call but many blocks per call", "pg_stat_statements で rows / calls が小さく、shared_blks_hit / calls が大きいクエリを特定") },
      { phase: "act", text: t("CREATE INDEX CONCURRENTLY ON ins_orders2 (customer_id);", "CREATE INDEX CONCURRENTLY ON ins_orders2 (customer_id);"), action: t("Create the index", "インデックスを作成する") },
      { phase: "after", text: t("seq_scan stops growing, the new index's idx_scan grows, the CPU area disappears", "作成後は seq_scan が止まり、新しいインデックスの idx_scan が増える。CPU の山が消える") },
      { phase: "prevent", text: t("Indexes with idx_scan = 0 cost writes and space: consider dropping them after checking when stats were reset", "idx_scan = 0 のインデックスは、統計のリセット時期を確認したうえで削除を検討") },
    ],
    waits: [
      ["CPU", "—", t("active with no wait event = reading rows on the CPU", "待機イベントなしで active ＝ CPU で行を読み続けている")],
      ["LWLock", "BufferContent", t("many sessions reading the same pages", "同じページへの同時アクセス")],
      ["IO", "DataFileRead", t("almost everything is cached", "ほぼキャッシュに載っている")],
    ],
    focusTitle: t("Rows read per Seq Scan", "1 回の Seq Scan で読む行数"),
    focusSrc: "seq_tup_read ÷ seq_scan vs n_live_tup",
    views: [
      {
        name: "pg_stat_user_tables",
        sql: `SELECT relname, seq_scan, seq_tup_read, idx_scan, n_live_tup,
       seq_tup_read / nullif(seq_scan, 0) AS rows_per_seq_scan
FROM pg_stat_user_tables WHERE schemaname = '{schema}'
ORDER BY seq_tup_read DESC LIMIT 3;`,
      },
      {
        name: "pg_stat_statements",
        sql: `SELECT left(query, 46) AS query, calls, round(mean_exec_time::numeric, 1) AS mean_ms,
       rows / calls AS rows_per_call, shared_blks_hit / calls AS blks_per_call
FROM pg_stat_statements WHERE userid = '{role}'::regrole AND calls > 0
ORDER BY total_exec_time DESC LIMIT 3;`,
      },
      {
        name: "pg_stat_user_indexes",
        sql: `SELECT relname, indexrelname, idx_scan, pg_size_pretty(pg_relation_size(indexrelid)) AS size
FROM pg_stat_user_indexes WHERE schemaname = '{schema}' AND relname = 'ins_orders2';`,
      },
    ],
    quiz: [
      {
        q: t("In pg_stat_user_tables, seq_tup_read ÷ seq_scan is about n_live_tup. What does it show?", "pg_stat_user_tables で、seq_tup_read ÷ seq_scan の値が n_live_tup とほぼ同じになっている。これが示すことはどれか。"),
        c: [t("autovacuum is not running", "autovacuum が実行されていない"), t("Every Seq Scan reads almost the whole table", "Seq Scan のたびにテーブルのほぼ全行を読んでいる"), t("Statistics are stale and ANALYZE is needed", "統計情報が古く、ANALYZE が必要である"), t("An index is broken", "インデックスが壊れている")],
        a: 1,
        e: t("seq_tup_read is the total rows read by Seq Scans and seq_scan their count; dividing gives rows per scan. If it equals the table's row count, every scan reads everything.", "seq_tup_read は Seq Scan で読んだ行の累計、seq_scan はその回数です。割り算で 1 回あたりの読み取り行数が出ます。それが表の行数と同じなら毎回全件を読んでいます。"),
      },
      {
        q: t("Which is true about an index with idx_scan = 0 in pg_stat_user_indexes?", "pg_stat_user_indexes で idx_scan が 0 のインデックスについて正しいものはどれか。"),
        c: [t("No scan has used it since the statistics were reset", "統計のリセット以降、そのインデックスを使ったスキャンが一度もない"), t("The index is broken", "インデックスが壊れている"), t("It needs VACUUM", "VACUUM が必要である"), t("It is a primary key, so it is not counted", "主キーなので集計されない")],
        a: 0,
        e: t("Unused indexes still cost on every write. Before dropping one, check when stats were reset, use on standbys, and whether it enforces uniqueness.", "使われていなくても、更新のたびに維持コストがかかります。削除前に、統計のリセット時期、スタンバイでの利用、一意制約として必要かを確認します。"),
      },
      {
        q: t("How do you create an index on a live table without blocking writes for a long time?", "稼働中のテーブルで、書き込みを長時間止めずにインデックスを作成する方法はどれか。"),
        c: [t("CREATE INDEX CONCURRENTLY", "CREATE INDEX CONCURRENTLY"), t("CREATE INDEX … WITH (fillfactor = 50)", "CREATE INDEX … WITH (fillfactor = 50)"), t("REINDEX TABLE", "REINDEX TABLE"), t("CLUSTER", "CLUSTER")],
        a: 0,
        e: t("CONCURRENTLY builds without blocking writes. It cannot run inside a transaction block, and a failure leaves an INVALID index that must be dropped and rebuilt.", "CONCURRENTLY は書き込みを止めずに作成します。トランザクションブロックの中では実行できず、失敗すると INVALID なインデックスが残るので、削除してやり直します。"),
      },
      {
        q: t("The hit ratio is 99.9 % but CPU is high and queries are slow. What is the most likely cause?", "キャッシュヒット率は 99.9 % なのに、CPU 使用率が高くクエリが遅い。原因として最も適切なものはどれか。"),
        c: [t("Seq Scans reading many in-memory pages every time", "メモリ上のページを毎回大量に読む Seq Scan"), t("disk I/O latency", "ディスク I/O の遅延"), t("waiting for WAL writes", "WAL の書き込み待ち"), t("frequent checkpoints", "チェックポイントの多発")],
        a: 0,
        e: t("Reading everything burns CPU even from shared buffers. Many active sessions with no wait event (CPU) are the sign.", "共有バッファ上でも、全件を読めば CPU を使い切ります。wait_event が空（CPU）の active なセッションが多いのが特徴です。"),
      },
    ],
  },
  // ─────────────────────────────── ckpt
  {
    id: "ckpt",
    title: t("Checkpoint storm", "チェックポイント多発"),
    sub: t("bulk load floods WAL", "大量ロードで WAL があふれる"),
    story: t(
      "From 0:30 a bulk load inserts rows into ins_load as fast as it can. WAL reaches max_wal_size before checkpoint_timeout, so requested checkpoints happen again and again.",
      "0:30 から、大量の行を ins_load にできるだけ速く取り込みます。checkpoint_timeout より先に WAL が max_wal_size に届き、要求によるチェックポイントが繰り返し起きます。",
    ),
    instanceWide: t("Checkpoints and WAL are shared by the whole instance: during the recording the load also affects other users, and their activity shows up in these counters.", "チェックポイントと WAL はインスタンス全体で共有です。記録中の負荷はほかの利用者にも影響し、ほかの利用者の活動もこの数値に混ざります。"),
    reading: [
      ["num_requested / num_timed", t("mostly timed", "timed が大半"), t("requested keeps growing", "requested ばかり増える"), t("WAL volume triggers checkpoints before checkpoint_timeout.", "5 分を待たず、WAL 量で前倒しのチェックポイントが続いている"), "requested"],
      ["wal_bytes per 10 s", t("a few MB", "数 MB"), t("hundreds of MB", "数百 MB"), t("Right after a checkpoint full_page_writes logs whole pages, so it grows even more.", "チェックポイント直後は full_page_writes でページ全体を WAL に書くため、さらに増える"), "walFast"],
      ["wal_buffers_full", t("about 0", "ほぼ 0"), t("grows", "増える"), t("WAL buffers fill up and backends write WAL themselves.", "WAL バッファが満杯になり、バックエンド自身が書き出している"), "buffersFull"],
    ],
    fix: [
      { phase: "diag", text: t("Compare num_requested with num_timed in pg_stat_checkpointer", "pg_stat_checkpointer の num_requested と num_timed の比率を見る") },
      { phase: "diag", text: t("Compare the growth of wal_bytes in pg_stat_wal with max_wal_size", "pg_stat_wal の wal_bytes の増え方を max_wal_size と比べる") },
      { phase: "act", text: t("Reduce WAL: load through an UNLOGGED staging table (ALTER SYSTEM SET max_wal_size is for the administrator)", "WAL 量そのものを減らす：UNLOGGED のテーブル経由で取り込む（max_wal_size の変更は管理者の仕事）"), action: t("Switch the load to an UNLOGGED table", "UNLOGGED テーブル経由に切り替える") },
      { phase: "after", text: t("Requested checkpoints stop and the IO after each checkpoint disappears", "要求チェックポイントが止まり、チェックポイント直後の IO の山が消える") },
      { phase: "prevent", text: t("Create indexes after the load; raise max_wal_size; check log_checkpoints", "インデックスは後から作る、max_wal_size を大きくする、log_checkpoints を確認する") },
    ],
    waits: [
      ["LWLock", "WALWrite", t("waiting for WAL buffers to be written", "WAL バッファの書き出しを待っている")],
      ["IO", "WalSync", t("waiting for WAL fsync", "WAL の fsync（永続化）待ち")],
      ["IO", "DataFileWrite", t("writing pages, e.g. right after a checkpoint", "チェックポイント直後などのページ書き出し")],
      ["CPU", "—", t("building and inserting rows", "行の変換と挿入")],
    ],
    focusTitle: t("Checkpoints since the start", "チェックポイントの契機（記録開始から）"),
    focusSrc: "pg_stat_checkpointer (difference)",
    views: [
      { name: "pg_stat_checkpointer", sql: "SELECT num_timed, num_requested, write_time, sync_time, buffers_written\nFROM pg_stat_checkpointer;  -- PostgreSQL 17+" },
      { name: "pg_stat_wal", sql: "SELECT wal_records, pg_size_pretty(wal_bytes) AS wal_bytes, wal_buffers_full\nFROM pg_stat_wal;" },
      { name: "pg_settings", sql: "SELECT name, setting, unit FROM pg_settings\nWHERE name IN ('max_wal_size', 'checkpoint_timeout', 'wal_buffers', 'checkpoint_completion_target');" },
    ],
    quiz: [
      {
        q: t("num_requested in pg_stat_checkpointer is far larger than num_timed. Which setting do you consider first?", "pg_stat_checkpointer の num_requested が num_timed より大幅に多い。最初に検討する設定変更はどれか。"),
        c: [t("shorten checkpoint_timeout", "checkpoint_timeout を短くする"), t("raise max_wal_size", "max_wal_size を大きくする"), t("lower shared_buffers", "shared_buffers を小さくする"), t("disable autovacuum", "autovacuum を無効にする")],
        a: 1,
        e: t("num_requested counts mostly checkpoints caused by WAL approaching max_wal_size. Raising max_wal_size moves them back to the time trigger (checkpoint_timeout).", "num_requested は主に WAL が max_wal_size に近づいたことで起きたチェックポイントです。max_wal_size を大きくすると、時間契機（checkpoint_timeout）に寄せられます。"),
      },
      {
        q: t("Which parameter sets the maximum time between checkpoints?", "チェックポイントの間隔の上限を時間で指定するパラメータはどれか。"),
        c: [t("checkpoint_completion_target", "checkpoint_completion_target"), t("checkpoint_timeout", "checkpoint_timeout"), t("max_wal_size", "max_wal_size"), t("wal_writer_delay", "wal_writer_delay")],
        a: 1,
        e: t("A checkpoint starts when checkpoint_timeout (5 min by default) or max_wal_size is reached first. checkpoint_completion_target spreads the writes over the interval.", "checkpoint_timeout（既定 5 分）か max_wal_size のどちらかに先に達するとチェックポイントが起きます。checkpoint_completion_target は書き出しを次の間隔のどこまでに分散するかです。"),
      },
      {
        q: t("Why does WAL volume tend to jump right after a checkpoint?", "チェックポイントの直後に WAL の量が増えやすい理由はどれか。"),
        c: [t("WAL buffers are reset", "WAL バッファがリセットされるから"), t("With full_page_writes, the first change to a page after a checkpoint logs the whole page", "full_page_writes により、チェックポイント後に初めて変更するページはページ全体を WAL に書くから"), t("autovacuum always starts", "autovacuum が必ず起動するから"), t("checkpoint_timeout gets shorter", "checkpoint_timeout が短くなるから")],
        a: 1,
        e: t("To recover from torn pages, the first change after a checkpoint writes a full page image (FPI). More checkpoints mean more WAL, which triggers more checkpoints — a vicious circle.", "部分書き込みからの復旧のため、チェックポイント後の最初の変更でページ全体（FPI）を記録します。チェックポイントが多いほど WAL が増え、さらにチェックポイントを呼ぶ悪循環になります。"),
      },
      {
        q: t("Up to PostgreSQL 16, where do you see the counts of timed and requested checkpoints?", "PostgreSQL 16 以前で、時間契機と要求契機のチェックポイント回数を確認できるのはどれか。"),
        c: [t("checkpoints_timed and checkpoints_req in pg_stat_bgwriter", "pg_stat_bgwriter の checkpoints_timed と checkpoints_req"), t("wal_records in pg_stat_wal", "pg_stat_wal の wal_records"), t("checkpoints in pg_stat_database", "pg_stat_database の checkpoints"), t("checkpoint_timeout in pg_settings", "pg_settings の checkpoint_timeout")],
        a: 0,
        e: t("PostgreSQL 17 moved them to pg_stat_checkpointer as num_timed / num_requested.", "PostgreSQL 17 で pg_stat_checkpointer に移り、num_timed / num_requested になりました。"),
      },
    ],
  },
];

export const TICK_SEC = 10;
export const TICKS = 30; // 5 minutes
export const TRIGGER_TICK = 3; // the problem starts at 0:30
export const FIX_TICK = 15; // the scripted fix runs at 2:30 (lock: an administrator at 3:20)
export const fixTickOf = (id: ScenarioId) => (id === "lock" ? 20 : FIX_TICK);

// One 10-second snapshot as the browser draws it.
export type Session = { pid: number; app: string; state: string; wet: string | null; we: string | null; age: number | null; q: string; blockedBy: number[] };
export type Tick = {
  i: number;
  at: string;
  aas: Record<"cpu" | "lock" | "lwlock" | "io" | "other", number>;
  waits: Record<string, number>; // "Type:event" → average active sessions
  sessions: Session[];
  kpi: { active: number; hit: number | null; tps: number; oldestXact: number; dead: number; deadRel: string; temp: number; tempFiles: number; req: number; timed: number };
  focus: { kind: "tree"; lines: [string, string][] } | { kind: "bars"; items: [string, number, string, string, boolean][]; max?: number };
  views: { name: string; sql: string; columns: string[]; rows: string[][]; text?: string; error?: string }[];
  signals: Record<string, boolean>;
};

export type Recording = {
  scenario: ScenarioId;
  status: "preparing" | "recording" | "done" | "failed" | "stopped";
  step: string;
  error?: string;
  startedAt: string | null;
  fixAt: number | null; // tick at which the fix ran
  fixBy: "you" | "auto" | null;
  ticks: Tick[];
  notes: string[];
};
