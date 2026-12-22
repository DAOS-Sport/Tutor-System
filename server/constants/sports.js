/**
 * 報名單的「項目」（游泳／羽球／網球）：後端唯一一份清單。
 *
 * 教練費由核算人員在系統外算，系統只負責讓 F-R01 上課紀錄匯出能把各項目分開對照。
 * 項目放在報名單（admin_enrollments.sport），不放在教練身上：同一位教練可能不只教一項。
 * 前端另有一份同內容的 client/admin/src/constants/sports.mjs；兩份由
 * tests/enrollment_sport_test.js 比對，不可漂移。
 */
'use strict';

const SPORT_SWIM = '游泳';
const SPORT_BADMINTON = '羽球';
const SPORT_TENNIS = '網球';
const SPORTS = [SPORT_SWIM, SPORT_BADMINTON, SPORT_TENNIS];
const DEFAULT_SPORT = SPORT_SWIM;

// 沒有人選項目的自動建單（家長報名、團購核准、舊課轉入）依場館決定；竹科（E）的家教是網球。
const VENUE_DEFAULT_SPORT = { E: SPORT_TENNIS };
const defaultSportForVenue = (venueId) => VENUE_DEFAULT_SPORT[venueId] || DEFAULT_SPORT;

const isSport = (value) => SPORTS.includes(value);
const SPORT_INVALID_MESSAGE = `項目只能是${SPORTS.map((s) => `「${s}」`).join('、')}`;

module.exports = { SPORT_SWIM, SPORT_BADMINTON, SPORTS, DEFAULT_SPORT, defaultSportForVenue, isSport, SPORT_INVALID_MESSAGE };
