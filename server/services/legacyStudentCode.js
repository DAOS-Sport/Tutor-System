'use strict';
/**
 * 註冊頁用舊系統的學員編號帶入學員姓名（竹科；櫃台把編號貼給家長）。
 *
 * 編號是連號，猜得到別人的，所以手機只回遮罩：家長仍要自己填舊系統登記的手機，
 * 夜間自動轉入（yazhengAutoTransfer）也是靠「手機＋學員姓名」才會把舊課程轉進來。
 */
const { pool } = require('../models/db');
const { builtMap } = require('./yazhengLegacy');

// 開放用編號帶入的場館；註冊頁的同名清單在 client/liff/src/utils/legacyCode.mjs。
const LEGACY_CODE_VENUES = ['E'];

const normalizeCode = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();
const maskPhone = (phone) => `${phone.slice(0, 2)}**-***-${phone.slice(-3)}`;

/** 還沒轉進新系統、有剩餘堂數的舊課程包；查不到或對到不只一支手機都回 null（交給櫃台）。 */
async function findByLegacyCode({ code, venueId }, db = pool) {
  const wanted = normalizeCode(code);
  if (!wanted || !LEGACY_CODE_VENUES.includes(venueId)) return null;
  const { rows } = await db.query(
    `SELECT p.seq, p.student_names, m.phone
       FROM yz_legacy_packages p JOIN yz_legacy_package_meta m ON m.seq = p.seq
      WHERE upper(p.member_code) = $1 AND m.venue_id = $2
        AND COALESCE(p.remaining_sessions, 0) > 0 AND m.phone ~ '^09[0-9]{8}$'
      ORDER BY p.seq`, [wanted, venueId]);
  const built = await builtMap(db, rows.map((r) => r.seq));
  const open = rows.filter((r) => !built.has(r.seq));
  if (new Set(open.map((r) => r.phone)).size !== 1) return null;
  const names = [...new Set(open.flatMap((r) => r.student_names).map((n) => String(n).trim()).filter(Boolean))];
  return names.length ? { student_names: names, phone_hint: maskPhone(open[0].phone) } : null;
}

module.exports = { LEGACY_CODE_VENUES, findByLegacyCode };
