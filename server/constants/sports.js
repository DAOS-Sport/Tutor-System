/**
 * 報名單的「項目」（游泳／羽球）：後端唯一一份清單。
 *
 * 教練費由核算人員在系統外算，系統只負責讓 F-R01 上課紀錄匯出能把兩個項目分開對照。
 * 項目放在報名單（admin_enrollments.sport），不放在教練身上：同一位教練可能兩個項目都教。
 * 前端另有一份同內容的 client/admin/src/constants/sports.mjs；兩份由
 * tests/enrollment_sport_test.js 比對，不可漂移。
 */
'use strict';

const SPORT_SWIM = '游泳';
const SPORT_BADMINTON = '羽球';
const SPORTS = [SPORT_SWIM, SPORT_BADMINTON];
const DEFAULT_SPORT = SPORT_SWIM;

const isSport = (value) => SPORTS.includes(value);

module.exports = { SPORT_SWIM, SPORT_BADMINTON, SPORTS, DEFAULT_SPORT, isSport };
