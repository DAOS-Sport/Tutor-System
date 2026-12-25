#!/usr/bin/env node
'use strict';
/**
 * 測試分層 runner
 *
 * tests/ 底下是腳本式測試（頂層 assert + exit 0/1，見 tests/README.md），
 * 原本沒有任何 npm 入口、只能手動一支一支 node 跑。這支把它們接起來。
 *
 *   node scripts/run-tests.js unit   零外部相依（預設）：不連 DB、不打網路
 *   node scripts/run-tests.js db     需要真實 Postgres；只吃 TEST_DATABASE_URL
 *   node scripts/run-tests.js e2e    委派既有的 tests/e2e/run_all.js（需先起 server）
 *
 * 分層是安全邊界，不是分類美學：DB 那層多數會 DELETE FROM identity_claims /
 * ragic_sync_outbox 做前置清理，對正式庫跑會直接毀資料。故 db 層採白名單式
 * fail-closed —— 只認 TEST_DATABASE_URL，永遠不會沿用 DATABASE_URL。
 *
 * 新增測試檔請同步加進下面的清單；未列入的檔案會讓 runner 直接失敗，
 * 避免有測試被靜默漏掉。
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server');

// 零外部相依：Ragic/LINE/物件儲存都是 stub 或純字串斷言，不碰 DB 也不出網路。
const UNIT = [
  'tests/legacy_lookup_match_test.js',
  'tests/legacy_lookup_import_test.js',
  'tests/legacy_lookup_pool_guard_test.js',
  // 11/03–11/04 在 Replit 新增的純 unit 測試（不連 DB），補進清單。
  'tests/legacy_settled_display_test.js',
  'tests/edit_enrollment_prices_test.js',
  'tests/manual_enroll_records_test.js',
  'tests/policy_handshake_test.js',
  'tests/promotion_form_defaults_test.js',
  'tests/refund_policy_notice_test.js',
  // 首頁、個人頁小圖示版面：入口、提醒卡、我的家庭面板與 44px 觸控目標（純原始碼＋SSR，不連 DB）。
  'tests/liff_icon_entries_test.js',
  'tests/session_quick_search_test.js',
  'tests/demo_seed_production_guard_test.js',
  'tests/error_boundary_taipei_test.js',
  'tests/graceful_shutdown_test.js',
  // #15 第 2 步：前端靜態檔快取／壓縮／舊 chunk 回 404。起本機 express，不連 DB。
  'tests/static_frontend_headers_test.js',
  // #15 第 3 步：路由切分護欄（第一屏同步、lazyPage 重試／重整策略）。純原始碼＋Node，不需前端依賴。
  'tests/route_code_splitting_test.js',
  'tests/open_errors_test.js',
  'tests/profile_information_notice_test.js',
  'tests/temp_email_case_test.js',
  'tests/sync_hardening_test.js',
  'tests/tutoring_feed_test.js',
  'tests/weekly_filters_2026_09_test.js',
  'tests/coach_home_layout_test.js',
  'tests/reconcile_group_focus_test.js',
  'tests/pii_mask_unicode_test.js',
  'tests/outbox_poison_guard_test.js',
  'tests/trial_price_multiplier_test.js',
  'tests/staff_badge_manual_roles_test.js',
  'tests/dashboard_permission_test.js',
  // 角色權限 A 期（憑證即時失效）與 B、C 期（變更紀錄、動作權限）。假的 pool，不連 DB。
  'tests/admin_session_revocation_test.js',
  // 員工中央登入：身分對應與拒絕條件。假的 pool 與本機假登入中心，不連 DB。
  'tests/central_staff_login_test.js',
  'tests/permission_audit_actions_test.js',
  'tests/error_boundary_test.js',
  // 測試套件本身的體檢。放第一個：它抓的是「其他測試有沒有在說謊」，
  // 而 manual_deduction_backdate 就這樣瞎了一段時間 —— 指向的元件早已搬走、
  // 每次 ENOENT，但檔尾沒有 exitCode，runner 一直記成 PASS。
  'tests/test_suite_integrity_test.js',
  'tests/admin_group_order_filter_ui_test.js',
  'tests/admin_role_gate_consistency_test.js',
  'tests/admin_return_to_test.js',
  'tests/admin_legacy_crosslinks_test.js',
  'tests/coach_order_bucket_test.js',
  'tests/liff_nav_consistency_test.js',
  'tests/coach_checkin_badge_style_test.js',
  'tests/coach_checkin_removed_test.js',
  'tests/manual_enroll_frozen_test.js',
  'tests/venue_zone_filter_test.js',
  'tests/venue_scope_family_cell_test.js',
  'tests/venue_scope_parent_home_ui_test.js',
  'tests/liff_area_entry_test.js',
  'tests/legacy_student_code_test.js',
  'tests/liff_line_relogin_test.js',
  'tests/venue_scope_tour_venue_test.js',
  'tests/guide_tour_targets_test.js',
  'tests/guide_tour_state_test.mjs',
  'tests/admin_zone_switch_ui_test.js',
  // 報名單加項目（游泳／羽球）：匯出欄位與樞紐分欄的鎖定測試（沒有羽球時與加項目之前逐欄一致）。
  'tests/enrollment_sport_test.js',
  // Issue #11：日期邏輯在不同 TZ 子行程下結果必須相同（台北跨日邊界）。
  'tests/timezone_independence_test.js',
  'tests/tx_single_connection_test.js',
  'tests/shared_class_checkin_contract_test.js',
  'tests/reconcile_email_test.js',
  'tests/venue_oa_deeplink_test.js',
  'tests/mail_describe_test.js',
  'tests/coach_session_date_range_test.js',
  'tests/coach_push_scope_test.js',
  'tests/manual_deduction_backdate_test.js',
  'tests/shared_datepicker_rollout_test.js',
  'tests/coach_bio_limit_test.js',
  'tests/db_client_error_guard_test.js',
  'tests/coach_avatar_test.js',
  'tests/enrollment_success_push_test.js',
  'tests/upload_error_test.js',
  'tests/course_tier_price_test.js',
  'tests/checkin_label_test.js',
  'tests/force_trigger_outbox_cli_test.js',
  'tests/group_payment_proof_test.js',
  'tests/group_auto_submit_test.js',
  'tests/integration_api_exposure_test.js',
  'tests/pricing_zone_schema_test.js',
  'tests/course_config_zone_test.js',
  'tests/course_config_zone_scan_test.js',
  'tests/course_types_zone_ui_test.js',
  'tests/h05_empty_guard_test.js',
  'tests/line_single_push_channel_test.js',
  'tests/line_parent_bind_compat_test.js',
  'tests/object_storage_db_fallback_test.js',
  'tests/object_storage_driver_test.js',
  'tests/object_storage_existence_test.js',
  'tests/piiMask_test.js',
  'tests/preflight_release_20260712_test.js',
  'tests/public_api_exposure_test.js',
  'tests/public_coach_field_exposure_test.js',
  'tests/refund_reason_parity_test.js',
  'tests/session_note_visibility_test.js',
  'tests/legacy_import_marker_test.js',
  'tests/claim_student_matcher_test.js',
  'tests/parent_demo_token_test.js',
  'tests/legacy_settled_payroll_test.js',
  'tests/promotion_label_test.js',
  'tests/promotion_order_test.js',
  'tests/parent_missing_email_test.js',
  'tests/missing_email_banner_test.js',
  'tests/identity_claim_constraint_test.js',
  'tests/register_input_guards_test.js',
  'tests/datetime_picker_outside_close_test.js',
  'tests/ragic_outbox_nightly_test.js',
  'tests/client_diagnostics_test.js',
  'tests/sessions_requirements_2026_09_test.js',
  'tests/course_expiry_test.js',
  'tests/rate_limit_test.js',
  'tests/ragic_canary_state_test.js',
  'tests/lifeguard_login_test.js',
  'tests/frontend_backoffice_gate_test.js',
  'tests/role_conflict_test.js',
  // 每個 modal 都要有高度上限與可捲的內層。原本 7 個彈窗在 375px 上
  // 底部按鈕永久不可達（其中手動扣課那個是 overflow-hidden，內容直接被裁掉），
  // 而唯一的出路是重整整頁 —— 那種壞法不會有人回報成 bug。
  'tests/mobile_modal_test.js',
  // 手機上彈窗要從底部升起（Uber 的做法：拇指在螢幕下半部，置中彈窗的按鈕
  // 落在最難按的位置），桌機維持置中。與上面那支管的是不同的事 ——
  // 那支管「有沒有高度上限與可捲內層」，這支管「位置與圓角有沒有跟著斷點換」。
  'tests/mobile_sheet_test.js',
  // 手機字級底線：抬得起來，而且絕不能漏到桌機。使用者明確要求桌機零變動，
  // 而全域覆寫 Tailwind 工具類最容易漏 —— max-width 寫成 768 就與 md: 重疊
  // 一個像素，桌機的 text-xs 跟著變大，而那種重疊看不出來、只有量了才知道。
  'tests/mobile_type_floor_test.js',
  // 橫排工具列要嘛收編 FilterBar、要嘛自帶手機規則。判準是「配對」：
  // 只有 w-full 而沒有對應的 md: 還原，等於為了手機把桌機也改掉了。
  'tests/filter_bar_adoption_test.js',
  // 救生員動線上的可點元素，手機上都要有 44px 命中區（桌機維持原密度）。
  // 第一版的解析器遇到屬性裡的箭頭函式就把標籤切斷，掃出 16 個假陽性 ——
  // 所以測試自己有一條在盯「抓不到 className 的比例」。
  'tests/mobile_touch_target_test.js',
  // 兩類「安靜壞掉」的前端錯誤：呼叫檔案裡不存在的函式（ReferenceError 被
  // try/catch 吃掉，症狀是「動作其實成功了，畫面卻說失敗」），以及把清單 API
  // 的資料當詳情 API 用（.map on undefined → ErrorBoundary → 整頁掛掉，
  // 而 mock 資料補齊了欄位，開發時看不到）。專案沒有 eslint。
  'tests/frontend_undefined_call_test.js',
  'tests/lazy_xlsx_test.js',
  'tests/react_hooks_order_test.js',
  // 清單分批載入。全量載入的壞法只在正式庫（破千筆）才會撞到 axios 的 10 秒逾時，
  // 開發機 151 筆怎麼點都是好的 —— 所以只能靠測試盯著 limit 有沒有被拿掉。
  'tests/list_pagination_test.js',
  // 學員的隔離區自癒判準要跟著家長的 updated_at 走：櫃檯補的是 parents.email，
  // 而 students.updated_at 一動也不動 —— 沒有這條，Email 補完之後那批學員會
  // 永遠留在隔離區、再也不會被推上 Ragic，而且完全沒有錯誤訊息。
  'tests/ragic_backup_quarantine_selfheal_test.js',
  // 檔案搬回 bucket 的安全性質：預設 dry-run、驗證通過才寫帳本、
  // 刪除是獨立旗標且刪前重驗。這支腳本會動到 334 MB 的正式資料。
  'tests/uploaded_files_bucket_migration_test.js',
  'tests/role_derive_test.js',
  'tests/staff_multi_role_test.js',
  'tests/admin_api_gate_coverage_test.js',
  'tests/role_gate_coverage_test.js',
  'tests/role_permissions_test.js',
  'tests/base_price_venue_test.js',
  'tests/z01_uid_naming_test.js',
  'tests/role_source_of_truth_test.js',
  'tests/ragic_data_no_visibility_test.js',
  'tests/ragic_freshness_test.js',
  'tests/ragic_h01_line_uid_test.js',
  'tests/ragic_h23_coefficient_test.js',
  'tests/ragic_parent_outbox_flag_test.js',
  'tests/ragic_query_retry_test.js',
  'tests/ragic_writer_test.js',
  'tests/ragic_status_page_test.js',
  'tests/ragic_webhook_intake_test.js',
  'tests/family_scope_test.js',
  'tests/reconcile_payment_proof_visibility_test.js',
  'tests/sync_failure_log_test.js',
  'tests/taipei_input_test.js',
  'tests/perf_baseline_assert_test.js',
  // z03 待登入封存：合成 pool / VM seam，不連 DB、不出網路。
  'tests/z03_awaiting_login_archive_test.js',
  'tests/z03_awaiting_login_sync_seam_test.js',
  'tests/ragic_timeline_gate_test.js',
  'tests/page_read_permission_test.js',
  'tests/customer_parent_reveal_scope_test.js',
  'tests/customer_parent_student_required_test.js',
  'tests/student_id_number_test.js',
  'tests/representative_role_rule_test.js',
  'tests/mcp_auth_key_test.js',
  'tests/e2e_test_db_guard_test.js',
  'tests/reconcile_mail_sweep_flag_test.js',
  'tests/compress_json_test.js',
  'tests/favicon_size_test.js',
  'tests/coach_card_group_total_test.js',
  'tests/coach_teaching_items_test.js',
  'tests/coach_filter_test.js',
  'tests/ragic_webhook_secret_test.js',
  'tests/period_provisioning_test.js',
  'tests/with_transaction_test.js',
  'tests/github_sync_test.js',
  'tests/release/canary_config_test.js',
  'tests/release/reconcile_image_pipeline_test.js',
  // #12 假成功／路由不明稽核：未知 /api JSON 404、SPA fallback、路由重複／遮蔽、catch 回成功。
  'tests/false_success_audit_test.js',
  // 健康 API（health-v1）：燈號規則的邊界、HEALTH_TOKEN 的 503／401／200。假的 pool，不連 DB。
  'tests/health_rules_test.js',
  'tests/health_pipelines_route_test.js',
  'tests/health_interval_jobs_test.js',
  'tests/health_errors_test.js',
  'tests/health_drilldown_test.js',
  'tests/yazheng_sync_test.js',
];

// 需要真實 Postgres。多數含破壞性前置清理，只可對拋棄式測試庫執行。
const DB = [
  'tests/admin_zone_switch_db_test.js',
  'tests/legacy_lookup_own_import_db_test.js',
  'tests/venue_scope_routes_db_test.js',
  'tests/venue_scope_promotions_db_test.js',
  'tests/venue_scope_coach_pages_db_test.js',
  'tests/venue_scope_parent_home_db_test.js',
  'tests/venue_scope_zone_entry_db_test.js',
  'tests/venue_scope_orders_db_test.js',
  'tests/family_accounts_db_test.js',
  'tests/venue_scope_families_db_test.js',
  'tests/venue_scope_referral_db_test.js',
  'tests/refund_entitlement_db_test.js',
  'tests/cron_slots_db_test.js',
  'tests/cron_dedupe_retention_db_test.js',
  'tests/course_entitlement_is_active_db_test.js',
  'tests/counter_entitlement_routes_db_test.js',
  'tests/expiry_reminder_scope_db_test.js',
  'tests/reconcile_group_link_db_test.js',
  'tests/ragic_webhook_inbox_db_test.js',
  'tests/student_audit_isolated_test.js',
  'tests/tutor_consistency_repair_db_test.js',
  'tests/checkout_peak_isolated_test.js',
  'tests/feature_tour_db_test.js',
  'tests/course_schedule_concurrency_test.js',
  'tests/bootstrap_clean_database_test.js',
  'tests/coach_teaching_items_db_test.js',
  // 2026-09-07 從 UNIT 搬來：這三支用 fetch 打 TEST_BASE（預設 http://localhost:3001）的活伺服器，
  // 伺服器沒起就 'fetch failed'。放在零外部相依的 unit 層等於每次都紅、而且紅得跟程式無關。
  'tests/rate_limit_policy_test.js',
  'tests/coach_unbind_line_test.js',
  'tests/sessions_venue_options_test.js',
  // 端到端：自己 spawn 一台 server、自己建 smoke_ 帳號、try/finally 清乾淨。
  // 不破壞既有資料，但需要真實 DATABASE_URL，所以歸在這一層而不是 unit。
  'tests/permission_smoke_test.js',
  'tests/reconcile_mail_sweep_db_test.js',
  'tests/coach_session_date_range_db_test.js',
  // Issue #11：業務日期 SQL 在連線 TimeZone=UTC／洛杉磯下仍得到台北答案。只算常數式，不碰資料表。
  'tests/timezone_sql_db_test.js',
  // D18／GitHub #13 業務規則盤點的後端證據（docs/business_rules_audit_2026-10.md）：
  // 人數＝組別、價格重算、團報快照、簽到守門、評價門檻。自建定價區與合成資料，finally 清乾淨。
  'tests/business_rules_audit_db_test.js',
  // 同一批規則的既有 in-process e2e（掛 router、只吃 DATABASE_URL、不需起 server）。
  // 原本只在 run_all.js 裡，而那一層要先起 server、平常沒人跑 —— 放進 db 層讓規則有固定的回歸。
  'tests/e2e/rules_20261014_group_trial.js',
  'tests/e2e/rules_20261015_d18_remaining.js',
  'tests/e2e/rules_20261014_d18_booking_cancel.js',
  'tests/parent_identity_closure_test.js',
  'tests/push_gate_test.js',
  'tests/checkout_auto_cancel_db_test.js',
  'tests/ragic_incremental_sync_test.js',
  'tests/ragic_z03_clean_delete_test.js',
  'tests/ragic_z03_tombstone_test.js',
  'tests/release/account_recovery_integration.js',
  'tests/release/admin_enrollment_line_name_test.js',
  'tests/release/application_rollback_rehearsal.js',
  'tests/release/multiple_candidate_integration.js',
  'tests/release/outbox_exact_processor_test.js',
  'tests/release/outbox_failure_test.js',
  'tests/release/parent_identity_release_cases.js',
  'tests/release/parent_registration_business_closure.js',
  'tests/release/record_652_registration_simulation.js',
  'tests/release/safety_invariants_test.js',
  'tests/release/schema_freshness_test.js',
  'tests/release/source_claim_concurrency_test.js',
  'tests/release/z03_persisted_error_recovery_test.js',
  'tests/release/z03_random_sample_login_test.js',
  'tests/release/z03_registration_form_50_batch_test.js',
  'tests/release/z03_same_source_duplicate_student_bind_test.js',
  // #12 假成功稽核：團購取消與名額回沖同交易、系統設定先驗後寫（真實路由 + 拋棄式庫）。
  'tests/false_success_db_test.js',
  'tests/z03_prebuilt_parent_claim_db_test.js',
  'tests/z03_claim_gate_db_test.js',
  // Z03 卡片儲存寫回 Ragic 時跳過 Ragic 已移除的舊匯入學員（present_in_latest_payload=FALSE）；Ragic 讀寫全 stub。
  'tests/z03_upgrade_skips_removed_students_db_test.js',
  // 同一戶兩位同名、身分證不同的孩子：Ragic ↔ 本地學員以身分證為主（Owner 2026-10-20）。
  'tests/student_sync_by_id_db_test.js',
  'tests/legacy_expiry_countdown_db_test.js',
  // 健康 API 的收集器在現行 schema 上逐支查詢；單一交易、結束 ROLLBACK。
  'tests/health_pipelines_db_test.js',
  'tests/yazheng_sync_db_test.js',
  'tests/yazheng_legacy_db_test.js',
  // 雅正轉 YZM-09：對上的舊課自動轉入。
  'tests/yazheng_auto_transfer_db_test.js',
  // 竹科註冊頁用舊學員編號帶入姓名（POST /api/auth/legacy-student-code）。
  'tests/legacy_student_code_db_test.js',
  'tests/legacy_packages_api_db_test.js',
  'tests/line_bot_sync_db_test.js',
  // 報名單加項目（游泳／羽球）：遷移、手動建檔、PATCH＋稽核、上課紀錄篩選、回填腳本；自建拋棄式庫。
  'tests/enrollment_sport_db_test.js',
  // 沒人選項目的自動建單依場館決定（竹科＝網球）。
  'tests/venue_default_sport_db_test.js',
  'tests/assign_placeholder_period_db_test.js',
  // 一次購買多期：第 n 期的到期日＝對帳日＋365×n 天（單人、家庭共班、團報）；試上 30 天。
  'tests/multi_period_expiry_db_test.js',
];

/** 漏網檢查：tests/ 與 tests/release/ 的每個 .js 都必須被分層，否則整輪失敗。 */
function assertNoUnclassified() {
  const listed = new Set([...UNIT, ...DB]);
  const found = [];
  for (const dir of ['tests', 'tests/release']) {
    for (const name of fs.readdirSync(path.join(ROOT, dir))) {
      if (name.endsWith('.js')) found.push(`${dir}/${name}`);
    }
  }
  const missing = found.filter((f) => !listed.has(f));
  if (missing.length) {
    console.error('未分類的測試檔（請加進 scripts/run-tests.js 的 UNIT 或 DB 清單）：');
    for (const m of missing) console.error(`  - ${m}`);
    process.exit(1);
  }
}

/** 逐支 spawn，cwd 固定為 server/（與 tests/README.md 的手動跑法一致）。 */
function runFiles(files, extraEnv) {
  const rootCwd = new Set([
    'tests/error_boundary_taipei_test.js',
    'tests/profile_information_notice_test.js',
    'tests/temp_email_case_test.js',
    'tests/sync_hardening_test.js',
    'tests/ragic_canary_state_test.js',
  ]);
  const results = [];
  for (const f of files) {
    const isolatedEnv = f === 'tests/student_audit_isolated_test.js' ? { STUDENT_AUDIT_ISOLATED: '1' }
      : f === 'tests/ragic_webhook_inbox_db_test.js' ? { RAGIC_INBOX_TEST_DATABASE_URL: extraEnv?.DATABASE_URL } : {};
    const r = spawnSync(process.execPath, [path.join(ROOT, f)], {
      cwd: rootCwd.has(f) ? ROOT : SERVER,
      stdio: 'inherit',
      env: { ...process.env, ...extraEnv, ...isolatedEnv },
    });
    results.push({ f, ok: r.status === 0 });
  }
  return results;
}

function report(results, label) {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n── ${label}：${results.length - failed.length}/${results.length} PASS`);
  for (const r of failed) console.log(`   FAIL  ${r.f}`);
  return failed.length === 0;
}

const tier = process.argv[2] || 'unit';

if (tier === 'unit') {
  assertNoUnclassified();
  // server/ 內建的 node:test 單元測試（原本的 npm test 內容）
  const nodeTest = spawnSync(process.execPath, ['--test', ...fs.readdirSync(path.join(SERVER, 'test')).filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('test', f))], { cwd: SERVER, stdio: 'inherit' });
  const ok = report(runFiles(UNIT), 'unit') && nodeTest.status === 0;
  if (nodeTest.status !== 0) console.log('   FAIL  server/test（node --test）');
  process.exit(ok ? 0 : 1);
}

if (tier === 'db') {
  assertNoUnclassified();
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    console.error('db 層需要 TEST_DATABASE_URL（指向拋棄式測試庫）。');
    console.error('刻意不沿用 DATABASE_URL：這些測試含 DELETE，對正式庫執行會毀資料。');
    process.exit(1);
  }
  if (url === process.env.DATABASE_URL) {
    console.error('TEST_DATABASE_URL 與 DATABASE_URL 相同，拒絕執行。');
    process.exit(1);
  }
  process.exit(report(runFiles(DB, { DATABASE_URL: url, E2E_TEST_DATABASE_VERIFIED: url }), 'db') ? 0 : 1);
}

if (tier === 'e2e') {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tests/e2e/run_all.js')], {
    cwd: ROOT, stdio: 'inherit',
  });
  process.exit(r.status === 0 ? 0 : 1);
}

console.error(`未知的層級：${tier}（可用：unit / db / e2e）`);
process.exit(1);
