/**
 * 教練教學項目（Ragic H01「教學項目」多選欄位 → coaches.teaching_items）。
 *
 * Ragic v=3 回陣列（["游泳","籃球"]），舊版 API 或別的讀取路徑可能拿到
 * "游泳|籃球"、逗號字串或空字串。這裡在讀 Ragic 的邊界一次轉成 string[]，
 * 之後 DB、API、前端都只處理陣列。
 */
const { H01 } = require('../config/ragicSchema');

const SEPARATORS = /[|,，、]/;

const SCHEMA_SQL = `
ALTER TABLE coaches ADD COLUMN IF NOT EXISTS teaching_items TEXT[] NOT NULL DEFAULT '{}';
`;

// 去空白、去空值、去重，保留 Ragic 上的順序。
function parseTeachingItems(raw) {
  const values = Array.isArray(raw) ? raw : [raw];
  const items = [];
  for (const value of values) {
    if (value == null) continue;
    for (const part of String(value).split(SEPARATORS)) {
      const item = part.trim();
      if (item && !items.includes(item)) items.push(item);
    }
  }
  return items;
}

// 欄位不在這筆資料裡回 null，代表「不知道」而不是「沒有」：
// Ragic 欄位若被改名，同步不能因此把全部教練的教學項目清空。
function extractH01TeachingItems(row) {
  for (const key of [H01.TEACHING_ITEMS, ...H01.TEACHING_ITEMS_DISPLAY_KEYS]) {
    if (row && Object.hasOwn(row, key)) return parseTeachingItems(row[key]);
  }
  return null;
}

module.exports = { SCHEMA_SQL, parseTeachingItems, extractH01TeachingItems };
