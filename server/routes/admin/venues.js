/**
 * 場館設定 (F-A03)
 *  GET    /api/admin/venues       → 全部場館（先 sync Ragic H05；best-effort）
 *  PATCH  /api/admin/venues/:id   → 更新場館資訊
 *
 * mock.js shape：
 *   { id, code, name, address, line_token,
 *     bank_institution_name, bank_branch_name, account_holder, account_number }
 */
const express = require('express');
const { pool } = require('../../models/db');
const { requireAdminAuth } = require('../../middlewares/adminAuth');
// F-A06：權限改由「角色權限管理」的設定決定。
const { requireResource, requireAnyBackoffice } = require('../../middlewares/requireResource');
const {
  syncVenuesFromRagic,
  diffVenuesFromRagic, applyVenueSync, VENUE_SYNC_FIELDS, ragicEnabled,
  isJobRunning,
} = require('../../services/ragicAdmin');

const router = express.Router();

function rowToVenueFull(r) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    address: r.address || '',
    line_token: r.line_token || '',
    bank_institution_name: r.bank_institution_name || '',
    bank_branch_name: r.bank_branch_name || '',
    account_holder: r.account_holder || '',
    account_number: r.account_number || '',
    is_active: r.is_active !== false,
    is_active_overridden_at: r.is_active_overridden_at || null,
  };
}

// 非 admin 角色只能看到顯示名稱用的安全欄位（給 venueMap[id]→name 之類顯示用）。
// LINE token / 銀行帳戶屬機敏資料，僅 admin 可看到。
function rowToVenuePublic(r) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    address: r.address || '',
    line_token: '',
    bank_institution_name: '',
    bank_branch_name: '',
    account_holder: '',
    account_number: '',
    is_active: r.is_active !== false,
  };
}

router.get('/', requireAdminAuth, requireAnyBackoffice(), async (req, res) => {
  try {
    // Task #54：場館同步改走「立即同步 Ragic」按鈕的兩階段 dry-run + confirm 流程；
    // 列表載入不再 auto-kickoff 寫入，避免在使用者確認前就動到 DB（覆寫保護仍會被
    // legacy syncVenuesFromRagic 尊重，但同步時機仍應由人工觸發）。
    // FR01 requests active options; the venue settings page still lists disabled venues.
    const activeFilter = req.query.activeOnly === '1' ? ' WHERE is_active = TRUE' : '';
    const r = await pool.query(`SELECT * FROM admin_venues${activeFilter} ORDER BY id`);
    const zone = req.adminZoneVenueIds;
    const rows = zone ? r.rows.filter((v) => zone.includes(v.id)) : r.rows;
    const isAdmin = req.adminUser?.role === 'admin';
    res.json(rows.map(isAdmin ? rowToVenueFull : rowToVenuePublic));
  } catch (err) {
    console.error('[admin/venues]', err);
    res.status(500).json({ error: 'list venues failed' });
  }
});

// Task #53 沿用既有 fire-and-forget 慣例（見 routes/admin/ragicStatus.js POST /sync）：
// 立刻回 202，實際同步在背景跑並寫入 ragic_sync_log；不再讓這個 HTTP request
// 卡在 freshness-canary 重試 + 全表拉取的耗時上（docs/ragic_sync_audit.md §1）。
// _singleflight（services/ragicAdmin.js）仍會把重複觸發合併成同一個背景 Promise。
router.post('/sync', requireAdminAuth, requireResource('venues'), async (req, res) => {
  const alreadyRunning = isJobRunning('venues');
  setImmediate(async () => {
    try {
      await syncVenuesFromRagic('manual');
    } catch (err) {
      console.warn('[admin/venues/sync] background failed:', err.message);
    }
  });
  res.status(202).json({
    ok: true,
    accepted: true,
    already_running: alreadyRunning,
    message: alreadyRunning
      ? '已有一次 H05 場館同步正在背景執行中，本次觸發會併入該次結果，請至「Ragic 連線狀態」查看。'
      : '已排入背景同步，請至「Ragic 連線狀態」查看結果。',
  });
});

// Task #54：兩階段同步 — 預設 dry-run；body.confirm=true 時依 selections 寫入。
router.post('/sync-ragic', requireAdminAuth, requireResource('venues'), async (req, res) => {
  try {
    if (!ragicEnabled()) {
      return res.status(502).json({ error: 'Ragic 未設定 (RAGIC_API_KEY / RAGIC_BASE_URL)' });
    }
    const body = req.body || {};
    if (body.confirm === true) {
      const selections = body.selections || {};
      const applied = await applyVenueSync(selections);
      return res.json({ confirmed: true, ...applied });
    }
    const diff = await diffVenuesFromRagic();
    return res.json(diff);
  } catch (err) {
    console.error('[admin/venues/sync-ragic]', err);
    res.status(502).json({ error: err.message || 'Ragic 同步失敗' });
  }
});

// Task #84：場館啟用 / 停用 — 同步寫 admin_venues + venues，並標記 is_active_overridden_at
// 已售出 (admin_enrollments) 的課程一律不取消；只阻擋未來的新報名 (server/routes/enrollments.js)。
router.patch('/:id/active', requireAdminAuth, requireResource('venues'), async (req, res) => {
  const { id } = req.params;
  // 強制要求 is_active 為明確 boolean — 避免 payload 漏欄位被當成「停用」誤觸發
  if (!req.body || typeof req.body.is_active !== 'boolean') {
    return res.status(400).json({ error: 'is_active (boolean) required' });
  }
  const isActive = req.body.is_active;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const cur = await client.query(`SELECT * FROM admin_venues WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'venue not found' });
    }
    const r = await client.query(
      `UPDATE admin_venues
          SET is_active = $2,
              is_active_overridden_at = NOW(),
              updated_at = NOW()
        WHERE id = $1 RETURNING *`,
      [id, isActive]
    );
    // 同步 LIFF 用的 venues 表（若該 row 不存在則 INSERT，避免日後 LIFF 看不到）
    // 一併同步 name / full_address，讓 venues 永遠鏡像 admin_venues 的顯示資訊。
    await client.query(
      `INSERT INTO venues (id, name, full_address, is_active)
         VALUES ($1, $2, $3, $4)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         full_address = EXCLUDED.full_address,
         is_active = EXCLUDED.is_active,
         updated_at = NOW()`,
      [id, r.rows[0].name, r.rows[0].address || '', isActive]
    );
    await client.query('COMMIT');
    res.json(rowToVenueFull(r.rows[0]));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[admin/venues/:id/active]', err);
    res.status(500).json({ error: 'toggle active failed' });
  } finally {
    client.release();
  }
});

router.patch('/:id', requireAdminAuth, requireResource('venues'), async (req, res) => {
  try {
    const { id } = req.params;
    const patch = req.body || {};
    const curR = await pool.query(`SELECT * FROM admin_venues WHERE id = $1`, [id]);
    if (!curR.rowCount) return res.status(404).json({ error: 'venue not found' });
    const cur = curR.rows[0];

    const fields = ['name', 'address', 'line_token', 'bank_institution_name',
                    'bank_branch_name', 'account_holder', 'account_number'];
    const values = fields.map((f) => patch[f] !== undefined ? patch[f] : cur[f]);

    // Task #54：標記覆寫旗標 — 對 Ragic 同步範圍內、且本次值與 DB 不同的欄位，
    // 紀錄手動覆寫時間，下次 sync confirm 寫入時會跳過。
    const overrideSets = [];
    for (const f of VENUE_SYNC_FIELDS) {
      if (patch[f] === undefined) continue;
      const newVal = patch[f] || '';
      const oldVal = cur[f] || '';
      if (newVal !== oldVal) overrideSets.push(`${f}_overridden_at = NOW()`);
    }
    const extra = overrideSets.length ? `, ${overrideSets.join(', ')}` : '';

    const r = await pool.query(
      `UPDATE admin_venues SET
         name = $2,
         address = $3,
         line_token = $4,
         bank_institution_name = $5,
         bank_branch_name = $6,
         account_holder = $7,
         account_number = $8,
         updated_at = NOW()${extra}
       WHERE id = $1 RETURNING *`,
      [id, ...values]
    );
    // Task: 場館資訊對應館別 — 名稱/地址/匯款帳戶同步寫回 LIFF 用的 venues 表，避免報名/團購頁
    // （server/routes/courses.js、groupOrders.js、venues.js 皆 JOIN venues）讀到舊值。
    // 修正（2026-07）：原本 ON CONFLICT 只更新銀行欄位，漏了 name / full_address，
    //   導致 F-A03 改場館名稱或地址後，LIFF 端 venues 永遠停在最初建立時的舊值（同步 bug）。
    // 若該 venues row 尚不存在則補建，避免日後 LIFF 查不到場館。
    const updated = r.rows[0];
    await pool.query(
      `INSERT INTO venues (id, name, full_address, bank_institution_name, bank_branch_name,
          account_holder, account_number, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name,
         full_address = EXCLUDED.full_address,
         bank_institution_name = EXCLUDED.bank_institution_name,
         bank_branch_name = EXCLUDED.bank_branch_name,
         account_holder = EXCLUDED.account_holder,
         account_number = EXCLUDED.account_number,
         updated_at = NOW()`,
      [id, updated.name, updated.address || '', updated.bank_institution_name || '',
       updated.bank_branch_name || '', updated.account_holder || '', updated.account_number || '']
    );
    res.json(rowToVenueFull(updated));
  } catch (err) {
    console.error('[admin/venues/:id PATCH]', err);
    res.status(500).json({ error: 'update venue failed' });
  }
});

module.exports = router;
