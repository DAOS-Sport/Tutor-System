'use strict';
/**
 * 註冊頁用學員編號帶入學員姓名（竹科；櫃台把編號貼給家長）。
 *
 * 舊系統編號是連號，猜得到別人的，所以手機只回遮罩：家長仍要自己填舊系統登記的手機，
 * 夜間自動轉入（yazhengAutoTransfer）也是靠「手機＋學員姓名」才會把舊課程轉進來。
 */
const { pool } = require('../models/db');
const { builtMap } = require('./yazhengLegacy');
const { normalizePhone } = require('./identityNormalizer');
const { studentIdNumberSql } = require('../utils/studentIdNumberSql');
const { normalizeStudentIdNumber } = require('../../client/shared/studentIdNumber.cjs');

// 開放用編號帶入的場館；註冊頁的同名清單在 client/liff/src/utils/legacyCode.mjs。
const LEGACY_CODE_VENUES = ['E'];
// 核對錯太多次後仍可用全新手機註冊的場館（Owner 2026-12-24）：目前和上面是同一批。
const QUICK_REGISTER_VENUES = LEGACY_CODE_VENUES;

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

/**
 * 家長填的手機已登記、還沒綁 LINE 的家庭：手機和學員編號（登記的學員編號就是證號）要同屬一戶才回姓名。
 * 對不上一律回 null，不透露錯的是手機還是編號；真正綁定時 claimZ03Identity 會再核對一次。
 */
async function findUnlinkedStudent({ code, venueId, phone }, db = pool) {
  const wanted = normalizeStudentIdNumber(code);
  const phoneCanonical = normalizePhone(phone);
  if (wanted.length < 8 || !/^09\d{8}$/.test(phoneCanonical) || !LEGACY_CODE_VENUES.includes(venueId)) return null;
  const { rows } = await db.query(
    `SELECT s.name_raw AS name
       FROM ragic_z03_students s JOIN ragic_z03_records r ON r.id = s.z03_record_id
      WHERE (r.phone_canonical = $1 OR regexp_replace(COALESCE(r.phone,''),'\\D','','g') = $1)
        AND r.status IN ('pending','resolved','manual_review') AND COALESCE(BTRIM(r.line_uid_raw),'') = ''
        AND s.present_in_latest_payload IS NOT FALSE AND s.classification IS DISTINCT FROM 'EMPTY_TEMPLATE_ROW'
        AND $2 IN (${studentIdNumberSql('s.id_number_raw')}, ${studentIdNumberSql('s.student_code_raw')})
        AND NOT EXISTS (SELECT 1 FROM parents b
          WHERE regexp_replace(COALESCE(b.phone,''),'\\D','','g') = $1 AND COALESCE(b.line_uid,'') <> '')
     UNION
     SELECT s.name FROM students s JOIN parents p ON p.id = s.parent_id
      WHERE regexp_replace(COALESCE(p.phone,''),'\\D','','g') = $1 AND COALESCE(p.line_uid,'') = '' AND s.is_active
        AND $2 IN (${studentIdNumberSql('s.id_number')}, ${studentIdNumberSql('s.student_code')})`,
    [phoneCanonical, wanted]);
  const names = [...new Set(rows.map((r) => String(r.name || '').trim()).filter(Boolean))];
  return names.length ? { student_names: names, phone_hint: null, linkable: true } : null;
}

module.exports = { LEGACY_CODE_VENUES, QUICK_REGISTER_VENUES, findByLegacyCode, findUnlinkedStudent };
