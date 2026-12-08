#!/usr/bin/env node
'use strict';
/**
 * 舊報名單回填「項目」（admin_enrollments.sport）。
 *
 * 規則：教練的教學項目（coaches.teaching_items）含「羽球」且不含「游泳」→ 該教練的報名單設為羽球；
 *       其餘一律不動（沒有 coach_id 對不到教練的單、教練兩個項目都教的單，都留在預設的游泳）。
 * 只動 sport 這一欄，不碰 updated_at 或其他欄位。
 * 冪等：只挑「現在還不是羽球」的單，所以 apply 之後重跑是 0 筆。
 *
 * 用法（只用 DATABASE_URL，由人在開發區或正式區手動執行）：
 *   node scripts/backfill-enrollment-sport.js            # dry-run，只印會改幾筆
 *   node scripts/backfill-enrollment-sport.js --apply    # 實際寫入
 */
const path = require('path');
const { pool } = require(path.join(__dirname, '..', 'server', 'models', 'db'));
const { SPORT_SWIM, SPORT_BADMINTON } = require(path.join(__dirname, '..', 'server', 'constants', 'sports'));

const APPLY = process.argv.includes('--apply');

// 只教羽球的教練：教學項目含羽球、且不含游泳。
const BADMINTON_ONLY_COACH_SQL = `
  c.id = ae.coach_id
  AND $1 = ANY(c.teaching_items)
  AND NOT ($2 = ANY(c.teaching_items))`;

function targetLabel() {
  try {
    const url = new URL(process.env.DATABASE_URL);
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`;
  } catch {
    return '（DATABASE_URL 無法解析）';
  }
}

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('需要 DATABASE_URL');
  console.log(`目標資料庫：${targetLabel()}`);
  console.log(APPLY ? '模式：--apply（會寫入）' : '模式：dry-run（不寫入；加 --apply 才寫）');

  const candidates = await pool.query(
    `SELECT COUNT(*)::int AS n, COUNT(DISTINCT ae.coach_id)::int AS coaches
       FROM admin_enrollments ae
       JOIN coaches c ON ${BADMINTON_ONLY_COACH_SQL}
      WHERE ae.sport IS DISTINCT FROM $1`,
    [SPORT_BADMINTON, SPORT_SWIM]
  );
  const { n, coaches } = candidates.rows[0];
  console.log(`會改成「${SPORT_BADMINTON}」的報名單：${n} 筆（來自 ${coaches} 位只教${SPORT_BADMINTON}的教練）`);

  if (!APPLY) {
    console.log('dry-run 結束，沒有寫入任何資料。');
    return;
  }
  if (n === 0) {
    console.log('沒有需要回填的報名單，沒有寫入任何資料。');
    return;
  }

  const updated = await pool.query(
    `UPDATE admin_enrollments ae
        SET sport = $1
       FROM coaches c
      WHERE ${BADMINTON_ONLY_COACH_SQL}
        AND ae.sport IS DISTINCT FROM $1`,
    [SPORT_BADMINTON, SPORT_SWIM]
  );
  console.log(`已寫入：${updated.rowCount} 筆。`);
}

main()
  .catch((err) => {
    console.error('[backfill-enrollment-sport] 失敗：', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
