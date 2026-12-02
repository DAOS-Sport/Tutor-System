/**
 * 全域系統設定 (F-A01)
 *  GET    /api/admin/settings      → { key: number, ... }
 *  PATCH  /api/admin/settings      → 部分更新，回傳合併後的整包
 *
 * mock.js settings shape（7 keys）：
 *   sessions_per_period, validity_days, expiry_notice_days,
 *   refund_fee_rate, transfer_fee, default_session_minutes, multi_confirm_minutes
 */
const express = require('express');
const { pool } = require('../../models/db');
const { requireAdminAuth } = require('../../middlewares/adminAuth');
// F-A06：權限改由「角色權限管理」的設定決定，不再寫死角色清單。
const { requireResource } = require('../../middlewares/requireResource');

const router = express.Router();

const ALLOWED_KEYS = [
  'sessions_per_period', 'validity_days', 'expiry_notice_days',
  'refund_fee_rate', 'transfer_fee', 'default_session_minutes', 'multi_confirm_minutes',
  // 推播安全閥（services/pushGate.js）。原本只能直接下 SQL 改 —— 那既容易打錯，
  // 也讓「開推播」變成需要資料庫權限的動作。值一律 0/1（push_max_per_hour 除外）。
  //
  // ⚠️ push_dry_run 預設是 1。只開 push_enabled 而忘了把 dry_run 關掉的話，
  // 閘門會放行但不送出 —— 看起來一切正常，實際上一則都沒發。這是最容易誤判的組合。
  'push_enabled', 'push_dry_run', 'push_max_per_hour',
  'push_event_checkin_confirmed_coach',
  // 家庭帳號的異動通知（services/familyNotify.js）
  'push_event_family_changed',
  'push_event_checkout_auto_cancel',
  // 未繳費自動取消的生效時間（epoch 毫秒，services/checkoutAutoCancel.js 第一次啟動時寫入）
  'checkout_auto_cancel_from_ms',
];

async function readAll() {
  const r = await pool.query(`SELECT key, value FROM admin_settings`);
  const out = {};
  for (const row of r.rows) out[row.key] = Number(row.value);
  return out;
}

// 系統設定僅 admin 可讀（含手續費率、轉讓費等規則性數字）。內部 API（例如
// enrollments router 計算退款）以服務內部 helper 直接讀 DB，不經這條路由。
router.get('/', requireAdminAuth, requireResource('settings'), async (req, res) => {
  try {
    res.json(await readAll());
  } catch (err) {
    console.error('[admin/settings]', err);
    res.status(500).json({ error: 'load settings failed' });
  }
});

router.patch('/', requireAdminAuth, requireResource('settings'), async (req, res) => {
  // #12 假成功稽核：以前不認得的 key 直接 continue、照回 200，畫面跳「系統設定已儲存」，
  // 實際上那個值根本沒寫（前後端 key 名對不上時沒有人會發現）；而且是邊驗邊寫，
  // 第三個值不是數字時前兩個已經寫進去了，畫面卻說「儲存失敗」。
  // 改成：先全部驗完（未知 key 一律 400），再在同一交易裡寫入。
  const patch = req.body || {};
  const entries = [];
  for (const [k, v] of Object.entries(patch)) {
    if (!ALLOWED_KEYS.includes(k)) {
      return res.status(400).json({ error: `不認得的設定項目「${k}」，未儲存任何變更`, code: 'SETTING_KEY_UNKNOWN' });
    }
    const n = Number(v);
    if (v === null || v === '' || Number.isNaN(n)) {
      return res.status(400).json({ error: `「${k}」必須為數字`, code: 'SETTING_NOT_NUMBER' });
    }
    entries.push([k, n]);
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    for (const [k, n] of entries) {
      await client.query(
        `INSERT INTO admin_settings (key, value, updated_at) VALUES ($1, $2, NOW())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [k, n]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[admin/settings PATCH]', err);
    return res.status(500).json({ error: 'update settings failed' });
  } finally {
    client.release();
  }
  try {
    res.json(await readAll());
  } catch (err) {
    console.error('[admin/settings PATCH readAll]', err);
    res.status(500).json({ error: '設定已儲存，但重新讀取失敗，請重新整理頁面確認', code: 'SETTINGS_READBACK_FAILED' });
  }
});

module.exports = router;
