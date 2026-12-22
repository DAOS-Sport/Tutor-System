// 報名單的「項目」（游泳／羽球／網球）：前端唯一一份清單。
// 後端另有一份 server/constants/sports.js；兩份由 tests/enrollment_sport_test.js 比對，不可漂移。
// 項目放在報名單，不放在教練身上：同一位教練可能不只教一項。

export const SPORT_SWIM = '游泳';
export const SPORT_BADMINTON = '羽球';
export const SPORT_TENNIS = '網球';
export const SPORTS = [SPORT_SWIM, SPORT_BADMINTON, SPORT_TENNIS];
export const DEFAULT_SPORT = SPORT_SWIM;

// 沒帶項目（舊資料、沒有報名單的課堂）或不認得的值一律視為游泳。
export const sportOf = (row) => (SPORTS.includes(row?.sport) ? row.sport : DEFAULT_SPORT);

// 手動建檔選教練後的預選：教學項目含「游泳」→ 游泳；否則依 SPORTS 順序取第一個有教的；都沒有→ 游泳。櫃台可再改。
export function defaultSportForCoach(teachingItems) {
  const items = Array.isArray(teachingItems) ? teachingItems : [];
  return SPORTS.find((sport) => items.includes(sport)) || DEFAULT_SPORT;
}
