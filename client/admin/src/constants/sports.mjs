// 報名單的「項目」（游泳／羽球）：前端唯一一份清單。
// 後端另有一份 server/constants/sports.js；兩份由 tests/enrollment_sport_test.js 比對，不可漂移。
// 項目放在報名單，不放在教練身上：同一位教練可能兩個項目都教。

export const SPORT_SWIM = '游泳';
export const SPORT_BADMINTON = '羽球';
export const SPORTS = [SPORT_SWIM, SPORT_BADMINTON];
export const DEFAULT_SPORT = SPORT_SWIM;

// 沒帶項目（舊資料、沒有報名單的課堂）一律視為游泳。
export const sportOf = (row) => (row?.sport === SPORT_BADMINTON ? SPORT_BADMINTON : SPORT_SWIM);

// 手動建檔選教練後的預選：教學項目含「羽球」且不含「游泳」→ 羽球，其餘游泳。櫃台可再改。
export function defaultSportForCoach(teachingItems) {
  const items = Array.isArray(teachingItems) ? teachingItems : [];
  return items.includes(SPORT_BADMINTON) && !items.includes(SPORT_SWIM) ? SPORT_BADMINTON : DEFAULT_SPORT;
}
