/**
 * Ragic API 封裝服務
 * H01 教練 / H05 場館 → 每次即時查詢
 * Z01 家長 / Z02 學員 → 雙向同步
 *
 * 寫回（upsertParent / upsertStudent）一律改用 Ragic Field ID 當 JSON key，
 * 避免後台中文欄位名被改名後寫回失效。caller 可傳「Field ID」或「中文欄位名」，
 * 服務層會統一翻譯成 Field ID 後再送出。
 *
 * 中文 → Field ID 對照來源：docs/ragic_api.md
 */
const axios = require('axios');
const { pool } = require('../models/db');
const {
  filterCanaryRecords,
  isCanaryRecord,
} = require('./ragicFreshness');
const ragicWriter = require('./ragicWriter');
const { maskName, maskPhone } = require('../utils/piiMask');
const { formatRagicDate } = require('../utils/dateTime');
const { normalizeStudentIdNumber, isValidStudentIdNumber, STUDENT_ID_LABEL, STUDENT_ID_FORMAT_ERROR } = require('../../client/shared/studentIdNumber.cjs');

// ── 館別代碼 → 名稱（寫回 Ragic 用）────────────────────────────────────────
// Ragic 的「館別」欄位（Z01 1002174 / Z02 1002175）存的是場館「名稱」（如「新北高中」），
// 但本地 venues.id 是「代碼」（如「B」）。若把代碼原樣寫進 Ragic，Ragic 不認得 → 視為空值
// → 整筆 status:INVALID「欄位 館別 為必填」（家長/學員編輯同步失敗的真因）。
// 故寫回前一律把代碼換成名稱；名稱清單小且少變動 → 記憶體快取 60s，避免每次寫入都打 DB。
let _venueLabelCache = null;
let _venueLabelAt = 0;
async function venueLabel(venueId) {
  const id = String(venueId || '').trim();
  if (!id) return '';
  if (!_venueLabelCache || Date.now() - _venueLabelAt > 60000) {
    try {
      const r = await pool.query('SELECT id, name FROM venues');
      _venueLabelCache = new Map(r.rows.map((row) => [String(row.id), row.name]));
      _venueLabelAt = Date.now();
    } catch (err) {
      console.warn('[Ragic] venueLabel 載入 venues 失敗，暫用原代碼:', err.message);
      return id;
    }
  }
  return _venueLabelCache.get(id) || id;
}

// Ragic 認證：必須用 `APIKey=` query 參數（Basic / Bearer header 都會被當 guest 拒絕，回 code:106）
// URL append：很多 RAGIC_FORM_* env 已帶 ?PAGEID=ruv，要用 & 而非第二個 ?，否則 ?api 會被吃進前一個 value
// Task #83：timeout 改成可由 env 覆蓋（H01 教練含子表 / H05 場館 expand 較慢）。
// 預設 60s：實測 H01_STAFF 同步偶發 ~35s 尖峰會超過舊預設 30s 而逾時失敗（約 25% 失敗率），
// 提高至 60s 給足餘裕；仍可由 RAGIC_TIMEOUT_MS 覆寫。
const RAGIC_TIMEOUT_MS = Number(process.env.RAGIC_TIMEOUT_MS) || 60000;
const RAGIC_API_VERSION = process.env.RAGIC_API_VERSION || '2025-01-01';
const client = axios.create({
  baseURL: process.env.RAGIC_BASE_URL,
  timeout: RAGIC_TIMEOUT_MS,
});

// Ragic 表單 env 可能被貼成「瀏覽器網址」而帶 ?PAGEID=… 之類 UI 參數：
// 對讀取(GET)無害(Ragic 忽略未知 param)，但寫入(POST)會被 Ragic 當成欄位 →
// 報「Field id PAGEID not found」整筆寫入靜默失敗。組 API URL 時一律先去掉 query string。
function _stripQuery(formPath) {
  return String(formPath || '').split('?')[0];
}

function _withApi(formPath) {
  return `${_stripQuery(formPath)}?api`;
}

function _recordPath(formPath, ragicRecordId) {
  return `${_stripQuery(formPath)}/${ragicRecordId}`;
}

function _apiParams(params = {}, options = {}) {
  const out = {
    version: RAGIC_API_VERSION,
    ...params,
    APIKey: process.env.RAGIC_API_KEY,
  };
  if (options.noCache) {
    out._ts = options.cacheBuster || `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
  return out;
}

function _requestOptions(params = {}, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.noCache) headers['Cache-Control'] = 'no-cache';
  return {
    params: _apiParams(params, options),
    headers,
    ...(Number.isFinite(options.timeout) && options.timeout > 0 ? { timeout: options.timeout } : {}),
  };
}

function _freshReadParams(params = {}) {
  const out = {
    ...params,
    ignoreFixedFilter: process.env.RAGIC_IGNORE_FIXED_FILTER === 'false' ? undefined : 'true',
  };
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key];
  }
  return out;
}

// Ragic 系統欄位「最後更新日期」(field 109) 官方查詢格式為 yyyy/MM/dd HH:mm:ss，
// 對應 Ragic 帳號所在時區（台灣，UTC+8，無日光節約時間，故用固定位移即可，
// 不需要 Intl timezone 轉換）。
const RAGIC_ACCOUNT_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
function _formatRagicDateTime(date) {
  const d = new Date(date.getTime() + RAGIC_ACCOUNT_UTC_OFFSET_MS);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}/${pad(d.getUTCMonth() + 1)}/${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

// Phase 5：增量同步查詢參數——`where=109,gte,<watermark>` + `order=109,ASC`
// （依 Last Update Date 由舊到新排序，讓分頁邊界穩定、也方便未來若要支援
// 「拉到一半中斷、下次從最後一筆的時間繼續」的續傳）。
function _changedSinceParams(watermarkDate) {
  return {
    where: `109,gte,${_formatRagicDateTime(watermarkDate)}`,
    order: '109,ASC',
  };
}

// 補償用：盡力刪除指定表單的多筆 record（失敗只記 log、不拋）。
// 用於「Z01 家長已建、Z02 學員寫一半失敗」時回滾，讓使用者可乾淨重試。
async function _bestEffortDelete(formPath, ragicRecordIds = []) {
  for (const rid of ragicRecordIds) {
    if (rid == null) continue;
    try {
      await ragicWriter.deleteByFormPath(formPath, rid, {
        actor: 'system',
        source: 'compensation-delete',
      });
    } catch (err) {
      console.error('[Ragic] 補償刪除失敗:', _stripQuery(formPath), rid, err.message);
    }
  }
}

// Ragic 寫入成功為 status:'SUCCESS'；'ERROR'(系統錯) / 'INVALID'(欄位驗證失敗，如必填缺漏)
// 等都代表沒寫進去。先前多處只擋 'ERROR' → 'INVALID' 被當成功靜默吞掉、整筆沒落地。
function _assertWriteOk(data) {
  const d = data || {};
  if (d.status && d.status !== 'SUCCESS') {
    throw new Error(`Ragic ${d.status} ${d.code || ''}: ${d.msg || ''}`.trim());
  }
  // 防「軟失敗靜默吞掉」：Ragic 寫入成功一定回 status:'SUCCESS' 且帶 record id。
  // 若回 200 卻既無 SUCCESS 狀態也無 record id（例如打到錯表單 / 回了非預期 JSON / 空 body），
  // 視為寫入失敗並拋錯，避免「看起來成功、實際沒落地」。
  const hasRecordId =
    d.ragicId != null ||
    d._ragicId != null ||
    (d.data && typeof d.data === 'object' && (d.data._ragicId != null || d.data.ragicId != null));
  if (d.status !== 'SUCCESS' && !hasRecordId) {
    throw new Error('Ragic 寫入未確認成功（回應無 SUCCESS 狀態且無 record id），疑似打到錯誤表單或回應異常');
  }
}

// Task #83 / docs/ragic_sync_audit.md §6 決策4：把 axios timeout / HTTP 錯誤正規化成
// 分類過的 error code + 中文友善文案，而不是 raw axios message。分類依據直接對應
// 「哪些錯誤值得重試」：逾時 / 連線層失敗（無回應）/ 429 / 5xx 是暫時性、值得重試；
// 401/403（認證）、404（端點不存在）、其餘 4xx（欄位/邏輯錯誤）不值得重試——重試
// 一個必然失敗的請求只會拖長總時間，不會提高成功率。
function _normalizeRagicError(err) {
  const isTimeout =
    err?.code === 'ECONNABORTED' ||
    err?.code === 'ETIMEDOUT' ||
    /timeout/i.test(err?.message || '');
  if (isTimeout) {
    const e = new Error('Ragic 慢回應，請稍後再試');
    e.code = 'RAGIC_TIMEOUT';
    e.cause = err;
    return e;
  }
  const status = err?.response?.status;
  // 有發出請求但完全沒收到回應（DNS 失敗 / 連線被拒 / 連線中途斷線，如
  // ECONNRESET、ENOTFOUND、ECONNREFUSED）——與逾時同屬暫時性網路層問題，值得重試。
  if (!status && err?.request) {
    const e = new Error(`Ragic 連線失敗：${err.code || err.message || '未知網路錯誤'}`);
    e.code = 'RAGIC_NETWORK_ERROR';
    e.cause = err;
    return e;
  }
  // Ragic / 上游回 HTTP 4xx/5xx 時，axios 的 err.message 只是無資訊量的
  // 「Request failed with status code 400」——存進 ragic_sync_log.error_message 後，
  // 後台「Ragic 連線狀態」卡片就只顯示這串神祕代碼，admin 無從判斷原因。
  // 這裡把真正的 HTTP 狀態 + Ragic 回應內容（msg/code 或前 200 字）萃取成可讀訊息，
  // 並依狀態碼分類成不同 error code（決定上層要不要重試）。
  if (status) {
    const body = err.response.data;
    let detail = '';
    if (typeof body === 'string') detail = body.replace(/<[^>]*>/g, ' ').trim().slice(0, 200);
    else if (body && typeof body === 'object') detail = (body.msg || body.message || JSON.stringify(body)).slice(0, 200);
    const e = new Error(`Ragic 回應 HTTP ${status}${detail ? `：${detail}` : ''}`);
    e.status = status;
    e.cause = err;
    if (status === 401 || status === 403) {
      e.code = 'RAGIC_AUTH_FAILED';
    } else if (status === 404) {
      e.code = 'RAGIC_ENDPOINT_NOT_FOUND';
    } else if (status === 429) {
      e.code = 'RAGIC_RATE_LIMITED';
    } else if (status === 408 || status >= 500) {
      e.code = 'RAGIC_HTTP_SERVER_ERROR';
    } else {
      e.code = 'RAGIC_HTTP_ERROR';
    }
    return e;
  }
  return err;
}

// 可重試：逾時、連線層失敗、429（頻率限制）、5xx/408（伺服器端暫時性錯誤）。
// 不可重試：401/403（認證失敗，重試不會變成功）、404（端點不存在）、其餘 4xx
// （欄位/語法錯誤——Ragic 官方文件與白名單校驗都不會因為重試而改變結果）、
// 以及 Ragic 200+status:'ERROR' 的應用層錯誤（RAGIC_APPLICATION_ERROR，通常是
// where= 語法或欄位問題，重試也是同樣結果）。
const RAGIC_RETRYABLE_CODES = new Set([
  'RAGIC_TIMEOUT',
  'RAGIC_NETWORK_ERROR',
  'RAGIC_RATE_LIMITED',
  'RAGIC_HTTP_SERVER_ERROR',
]);

const RAGIC_QUERY_MAX_RETRIES = Number(process.env.RAGIC_QUERY_MAX_RETRIES) || 3;
const RAGIC_QUERY_RETRY_BASE_MS = Number(process.env.RAGIC_QUERY_RETRY_BASE_MS) || 500;

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 不准把 timeout 單純調大當修復——這裡改用「短逾時 + 對暫時性錯誤重試」：
// exponential backoff（base * 2^(attempt-1)）+ jitter，只對 RAGIC_RETRYABLE_CODES
// 重試；非暫時性錯誤（認證/端點不存在/欄位錯誤）第一次失敗就直接拋出，不浪費重試。
// 重試次數用盡時，外層錯誤改標 RAGIC_RETRY_EXHAUSTED，並附上 retryCount 與最後一次
// 的真正錯誤（cause），讓呼叫端知道「已經試過幾次、最後死在哪一種錯誤」。
async function query(formPath, params = {}, options = {}) {
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : RAGIC_QUERY_MAX_RETRIES;
  const requestOptions = _requestOptions(params, options);
  const url = _withApi(formPath);
  let attempt = 0;
  let res;
  for (;;) {
    try {
      res = await client.get(url, requestOptions);
      break;
    } catch (rawErr) {
      const normalized = _normalizeRagicError(rawErr);
      if (RAGIC_RETRYABLE_CODES.has(normalized.code) && attempt < maxRetries) {
        attempt += 1;
        const backoffMs = RAGIC_QUERY_RETRY_BASE_MS * (2 ** (attempt - 1));
        const jitterMs = backoffMs * 0.3 * Math.random();
        await _sleep(backoffMs + jitterMs);
        continue;
      }
      if (attempt > 0) {
        const exhausted = new Error(`Ragic 重試 ${attempt} 次後仍失敗：${normalized.message}`);
        exhausted.code = 'RAGIC_RETRY_EXHAUSTED';
        exhausted.retryCount = attempt;
        exhausted.cause = normalized;
        throw exhausted;
      }
      normalized.retryCount = 0;
      throw normalized;
    }
  }
  // Ragic 錯誤回應仍是 200 + JSON：{ status:'ERROR', msg, code }；要顯式拋出，避免被當成資料
  // swallow。這類是應用層（欄位/語法）錯誤，不屬於可重試的暫時性錯誤，故不進上面的重試迴圈。
  if (res.data && typeof res.data === 'object' && res.data.status === 'ERROR') {
    const e = new Error(`Ragic ${res.data.code}: ${res.data.msg}`);
    e.code = 'RAGIC_APPLICATION_ERROR';
    e.retryCount = attempt;
    throw e;
  }
  return res.data;
}

// Phase 6 smoke script 用：單頁查詢，直接暴露 limit/offset/where/order/listing/
// subtables/naming 控制權，不像 getAllStaff 等封裝函式會做欄位過濾或跨頁合併——
// 回傳原始 Ragic 回應（物件，key 為 record id）加上量測用的 duration_ms/http_status。
async function fetchPage(formPath, {
  limit = 100, offset = 0, where, order, listing, subtables, naming,
} = {}) {
  const params = { limit, offset };
  if (where) params.where = where;
  if (order) params.order = order;
  if (listing != null) params.listing = listing;
  if (subtables != null) params.subtables = subtables;
  if (naming) params.naming = naming;
  const started = Date.now();
  const data = await query(formPath, params);
  const durationMs = Date.now() - started;
  const rows = data && typeof data === 'object' ? Object.values(data) : [];
  return { rows, durationMs, count: rows.length };
}

async function probeForm(formPath, params = {}, options = {}) {
  const started = Date.now();
  const data = await query(formPath, { limit: 1, ...params }, options);
  let count = 0;
  if (Array.isArray(data)) {
    count = data.length;
  } else if (data && typeof data === 'object') {
    count = Object.keys(data).filter((key) => !['status', 'msg', 'message', 'code'].includes(key)).length;
  }
  return {
    ok: count > 0,
    empty: count === 0,
    count,
    duration_ms: Date.now() - started,
  };
}

// Task #83：H01 教練 / H05 場館分頁拉取（Ragic 支援 ?limit=N&offset=N）
// 避免單次回應 payload 過大導致 timeout。回傳合併後的 records map（同 query() 形狀）。
const RAGIC_PAGE_SIZE = Number(process.env.RAGIC_PAGE_SIZE) || 200;
const RAGIC_MAX_PAGES = Number(process.env.RAGIC_MAX_PAGES) || 50; // 上限 10000 筆，足夠 H01/H05
// 預設批次並發頁數：H01/H05 筆數少，1 即可；Z01 傳 3 加速拉取。
async function queryAllPaged(formPath, params = {}, concurrency = 1, options = {}) {
  const merged = {};
  let page = 0;
  while (page < RAGIC_MAX_PAGES) {
    const batchSize = Math.min(concurrency, RAGIC_MAX_PAGES - page);
    const offsets = Array.from({ length: batchSize }, (_, i) => (page + i) * RAGIC_PAGE_SIZE);
    const pages = await Promise.all(
      offsets.map((offset) => query(formPath, { ...params, limit: RAGIC_PAGE_SIZE, offset }, options))
    );
    let done = false;
    for (const pageData of pages) {
      if (!pageData || typeof pageData !== 'object') { done = true; break; }
      const keys = Object.keys(pageData);
      if (keys.length === 0) { done = true; break; }
      Object.assign(merged, pageData);
      if (keys.length < RAGIC_PAGE_SIZE) { done = true; break; } // 最後一頁
    }
    page += batchSize;
    if (done) break;
  }
  return merged;
}

// Complete paginated read followed by a second lightweight ID scan.
// A failed check, missing ID, duplicate page or page limit cannot become a successful snapshot.
async function queryAllPagedWithIntegrity(formPath, params = {}, concurrency = 1, options = {}) {
  // Two complete ID scans detect omitted/duplicate pages; errors never count as an empty page.
  async function scan(extra = {}) {
    const merged = {};
    let naturalEnd = false;
    let duplicate = false;
    for (let page = 0; page < RAGIC_MAX_PAGES;) {
      const size = Math.min(concurrency, RAGIC_MAX_PAGES - page);
      const pages = await Promise.all(Array.from({ length: size }, (_, i) =>
        query(formPath, { ...params, ...extra, limit: RAGIC_PAGE_SIZE, offset: (page + i) * RAGIC_PAGE_SIZE }, { ...options, noCache: true })));
      for (const data of pages) {
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          throw Object.assign(new Error('Ragic returned an invalid page'), { code: 'RAGIC_INVALID_PAGE' });
        }
        const entries = Object.entries(data);
        for (const [id, row] of entries) {
          if (!row || typeof row !== 'object' || String(row._ragicId ?? '') !== id) {
            throw Object.assign(new Error('Ragic returned a record without a matching ID'), { code: 'RAGIC_INVALID_RECORD_ID' });
          }
          if (Object.hasOwn(merged, id)) duplicate = true;
          merged[id] = row;
        }
        if (entries.length < RAGIC_PAGE_SIZE) { naturalEnd = true; break; }
      }
      page += size;
      if (naturalEnd) break;
    }
    return { merged, truncated: !naturalEnd, duplicate };
  }
  const first = await scan();
  if (first.truncated || first.duplicate) {
    return { records: Object.values(first.merged), truncated: first.truncated, boundaryMismatch: first.duplicate };
  }
  // The second scan needs IDs only; exclude subtables to keep traffic low.
  const second = await scan({ subtables: 0, fetchDomainIds: '109' });
  const ids = Object.keys(first.merged);
  const mismatch = second.duplicate || ids.length !== Object.keys(second.merged).length
    || ids.some(id => !Object.hasOwn(second.merged, id));
  return { records: Object.values(first.merged), truncated: second.truncated, boundaryMismatch: mismatch };
}

async function getRecordByRagicId(formPath, ragicRecordId, params = {}, options = {}) {
  if (!ragicRecordId) return null;
  const data = await query(_recordPath(formPath, ragicRecordId), params, options);
  if (!data || typeof data !== 'object') return null;
  if (data._ragicId || data.ragicId) return data;
  return Object.values(data)[0] || null;
}

// Compatibility names retained for existing callers; synchronization no longer writes a Canary.
async function queryAllPagedWithFreshness(sheetCode, formPath, params = {}, concurrency = 1) {
  return queryAllPagedWithIntegrityAndFreshness(sheetCode, formPath, params, concurrency);
}

async function queryAllPagedWithIntegrityAndFreshness(sheetCode, formPath, params = {}, concurrency = 1) {
  const snapshot = await queryAllPagedWithIntegrity(formPath, _freshReadParams(params), concurrency, { noCache: true });
  if (snapshot.truncated || snapshot.boundaryMismatch || (!snapshot.records.length && !params.where)) {
    throw Object.assign(new Error(`Ragic ${sheetCode} source ID verification failed`), { code: 'RAGIC_SOURCE_SET_INCOMPLETE' });
  }
  return { ...snapshot, raw_records: snapshot.records, records: filterCanaryRecords(snapshot.records, sheetCode),
    integrity_verified: true, source_count: snapshot.records.length, freshness: {}, stale_read: false };
}


// ─────────────────────────────────────────────────────────────
// 簡易 in-process TTL 快取，避免高併發打爆 Ragic（不引入 Redis）
// ─────────────────────────────────────────────────────────────
const CACHE_TTL_MS = Number(process.env.RAGIC_CACHE_TTL_MS ?? 5 * 60 * 1000);
const CACHE_DISABLED = CACHE_TTL_MS <= 0;
const CACHE_MAX = 64;
const _cache = new Map(); // key -> { v, exp }
function _cacheGet(key) {
  const hit = _cache.get(key);
  if (!hit) return null;
  if (hit.exp < Date.now()) { _cache.delete(key); return null; }
  return hit.v;
}
function _cacheSet(key, v) {
  if (_cache.size >= CACHE_MAX) _cache.delete(_cache.keys().next().value);
  _cache.set(key, { v, exp: Date.now() + CACHE_TTL_MS });
}
function _cacheInvalidate(prefix) {
  for (const k of _cache.keys()) if (k.startsWith(prefix)) _cache.delete(k);
}
async function cached(key, fn) {
  if (CACHE_DISABLED) return fn();
  const hit = _cacheGet(key);
  if (hit !== null) return hit;
  const v = await fn();
  _cacheSet(key, v);
  return v;
}

// 把 應徵職務 統一成可 substring-search 的字串（H01 該欄可能是 string 或 array，
// array 元素也可能是 "體育署救生員,教練" 這種複合字串）
function _roleStr(r) {
  const v = r['應徵職務'];
  if (Array.isArray(v)) return v.join(',');
  return v || '';
}

// H01：在職教練（5 分鐘快取，分頁拉取）
async function getActiveCoaches() {
  return cached('h01:coaches', async () => {
    const data = await queryAllPaged(process.env.RAGIC_FORM_H01, { '在職狀態': '在職' });
    return filterCanaryRecords(Object.values(data), 'H01').filter(r => _roleStr(r).includes('教練'));
  });
}

// H01：行政櫃檯（5 分鐘快取，分頁拉取）
async function getCounterStaff() {
  return cached('h01:counter', async () => {
    const data = await queryAllPaged(process.env.RAGIC_FORM_H01, { '在職狀態': '在職' });
    return filterCanaryRecords(Object.values(data), 'H01')
      .filter(r => _roleStr(r).includes('行政櫃台') || _roleStr(r).includes('行政櫃檯'));
  });
}

// H01：全員工（角色指派用，5 分鐘快取，分頁拉取）
async function getAllStaff() {
  return cached('h01:all', async () => filterCanaryRecords(Object.values(await queryAllPaged(process.env.RAGIC_FORM_H01)), 'H01'));
}

async function getAllStaffWithFreshness() {
  return queryAllPagedWithFreshness('H01', process.env.RAGIC_FORM_H01);
}

async function getAllStaffWithIntegrityAndFreshness() {
  return queryAllPagedWithIntegrityAndFreshness('H01', process.env.RAGIC_FORM_H01);
}

// Phase 5（docs/ragic_sync_audit.md）：H01 增量拉取，只抓 Ragic 系統欄位「最後更新日期」
// (field 109) >= watermark 的列。不套用完整性 gate（truncated/boundaryMismatch 只對「宣稱
// 拿到全部」的全量快照有意義；增量本來就只拿變更子集，caller 端也不會用它做刪除判斷）。
async function getAllStaffChangedSinceWithFreshness(watermarkDate) {
  return queryAllPagedWithFreshness('H01', process.env.RAGIC_FORM_H01, _changedSinceParams(watermarkDate));
}

async function getAllStaffCoefficientRows() {
  const formPath = process.env.RAGIC_FORM_H23 || 'https://ap7.ragic.com/xinsheng/general-information/23';
  return Object.values(await queryAllPaged(formPath, {}, 1, { noCache: true }));
}

async function getAllStaffCoefficientRowsRaw() {
  const formPath = process.env.RAGIC_FORM_H23 || 'https://ap7.ragic.com/xinsheng/general-information/23';
  return Object.values(await queryAllPaged(formPath, {}, 1, { noCache: true }));
}

// Z01：全量家長清單（Ragic → 本地每日全量拉取用；刻意不套 cached()，
// 排程每次都要拿當下最新資料，語意同 getAllStaff 但不走 5 分鐘快取）
async function getAllParents() {
  // Z01 約 1500 筆；並發 3 頁同時拉，把循序 7 趟縮成 3 趟，大幅減少 Ragic 網路等待。
  return filterCanaryRecords(Object.values(await queryAllPaged(process.env.RAGIC_FORM_Z01, {}, 3)), 'Z01');
}

// P1.1 決策4：帶完整性檢查的 Z01 全量拉取，供夜間 pull / quarantine 掃描使用
// （取代直接呼叫 getAllParents，讓 caller 能在 truncated/boundaryMismatch 時 hard-fail）。
async function getAllParentsWithIntegrity() {
  return queryAllPagedWithIntegrity(process.env.RAGIC_FORM_Z01, {}, 3);
}

async function getAllParentsWithIntegrityAndFreshness() {
  return queryAllPagedWithIntegrityAndFreshness('Z01', process.env.RAGIC_FORM_Z01, {}, 3);
}

// Phase 5（docs/ragic_sync_audit.md）：Z01 增量拉取，理由同 getAllStaffChangedSinceWithFreshness。
async function getAllParentsChangedSinceWithFreshness(watermarkDate) {
  return queryAllPagedWithFreshness('Z01', process.env.RAGIC_FORM_Z01, _changedSinceParams(watermarkDate), 3);
}

// P1.1 決策4：Z01 schema-drift 偵測（嫌疑3 CONFIRMED 的主動偵測版）。
// 入站 GET 完全靠中文顯示名稱取值（mapZ01Parent/parseZ01Students），Field ID 在 Ragic
// 後台若被改了顯示名稱、程式這邊 ragicSchema.js 沒跟著改，中文名 keyed 的讀取會全部
// 讀到空字串 → 全量誤判成待整理/誤刪（見 docs/ragic-recon-investigation-20260707.md §2）。
// 用 `?api&def=1`（docs/ragic_api.md 已文件化的 schema 探索端點）抓 Ragic 端目前真實的
// 「Field ID → 顯示名稱」，逐一比對 ragicSchema.js 凍結定義，任何一個對不上就回報 drifted。
async function checkZ01SchemaDrift() {
  const data = await query(process.env.RAGIC_FORM_Z01, { def: 1 });
  const liveNameById = new Map();
  const fields = (data && typeof data === 'object' && data.fields) || {};
  for (const [key, val] of Object.entries(fields)) {
    if (key.startsWith('fid') && val && val.name) {
      liveNameById.set(key.slice(3), val.name);
    } else if (key.startsWith('stid') && val && typeof val === 'object') {
      for (const [subKey, subVal] of Object.entries(val)) {
        if (subKey.startsWith('fid') && subVal && subVal.name) {
          liveNameById.set(subKey.slice(3), subVal.name);
        }
      }
    }
  }

  const mismatches = [];
  const checkGroup = (fieldMap, label) => {
    for (const [expectedName, fieldId] of Object.entries(fieldMap || {})) {
      const liveName = liveNameById.get(String(fieldId));
      if (liveName === undefined) {
        mismatches.push({ group: label, fieldId, expectedName, liveName: null, reason: 'field_missing' });
      } else if (liveName !== expectedName) {
        mismatches.push({ group: label, fieldId, expectedName, liveName, reason: 'name_changed' });
      }
    }
  };
  checkGroup(Z01_FIELDS, 'Z01');
  checkGroup(Z01_STUDENT_FIELDS, 'Z01_STUDENT');

  return { drifted: mismatches.length > 0, mismatches };
}

// Parent UID write gate: fetch the current Z01 definition with an explicit
// cache buster and expose the real HTTP status/metadata for auditable
// freshness evidence. The returned endpoint never contains API credentials.
async function fetchZ01DefinitionFresh({ correlationId = null } = {}) {
  const formPath = process.env.RAGIC_FORM_Z01;
  if (!formPath) {
    const err = new Error('RAGIC_FORM_Z01 is not configured');
    err.code = 'RAGIC_SCHEMA_NOT_VERIFIED';
    throw err;
  }
  const endpoint = `${_stripQuery(formPath)}?api&def=1`;
  const fetchedAt = new Date();
  try {
    const response = await client.get(_withApi(formPath), _requestOptions(
      { def: 1 },
      {
        noCache: true,
        cacheBuster: `${fetchedAt.getTime()}-${correlationId || Math.random().toString(36).slice(2, 10)}`,
        headers: correlationId ? { 'X-Correlation-ID': String(correlationId) } : {},
      }
    ));
    if (response.data && typeof response.data === 'object' && response.data.status === 'ERROR') {
      const err = new Error(`Ragic ${response.data.code}: ${response.data.msg}`);
      err.code = 'RAGIC_APPLICATION_ERROR';
      throw err;
    }
    const headers = response.headers || {};
    return {
      fetchedAt,
      endpoint,
      sheetPath: _stripQuery(formPath),
      httpStatus: Number(response.status),
      data: response.data,
      responseMetadata: {
        etag: headers.etag || null,
        last_modified: headers['last-modified'] || null,
        response_date: headers.date || null,
        ragic_version: headers['x-ragic-version'] || null,
      },
    };
  } catch (rawErr) {
    if (rawErr?.code && rawErr.code.startsWith('RAGIC_') && !rawErr.response) throw rawErr;
    throw _normalizeRagicError(rawErr);
  }
}

// 註（Task #95 政策定案）：H01 員工資料一律「Ragic → 系統」單向，本系統**不寫** H01。
// 曾實作 admin 編輯寫回（syncStaffToRagicStrict），後依政策移除：
//   1. Ragic 為人事權威資料庫，異動一律請 HR 在 Ragic 操作，系統同步帶回即可。
//   2. 技術面也不可行性高：實測 H01 新建必填欄位 14 個全為 HR 專屬資料（國籍/直屬主管/
//      HR專員/系統群組…）；更新時整筆重驗，紀錄缺任一必填（教學項目/400Line訊息…）即 INVALID。
// 實機驗證過的欄位對應（留供查考）：3000933=姓名、3001424=手機（顯示名「手機」）、
// 3000940=電子郵件信箱、3000937=部門（**多選**，值為場館名稱陣列）、3000935=員工編號。

// H05：場館清單（履約中，非內勤；5 分鐘快取，分頁拉取）
async function getActiveVenues() {
  return cached('h05:venues', async () => {
    const data = await queryAllPaged(process.env.RAGIC_FORM_H05, { '履約狀態': '履約中' });
    return filterCanaryRecords(Object.values(data), 'H05').filter(r => r['營運性質'] !== '內勤單位');
  });
}

async function getActiveVenuesWithFreshness() {
  const result = await queryAllPagedWithFreshness('H05', process.env.RAGIC_FORM_H05, { '履約狀態': '履約中' });
  if (result.stale_read) return result;
  return {
    ...result,
    records: result.records.filter(r => r['營運性質'] !== '內勤單位'),
  };
}

// =====================================================================
// Ragic 欄位 ID 表（中文欄位 → Field ID）
// 唯一真實來源已搬到 server/config/ragicSchema.js（凍結點）。
// 這裡只 require 回來、保留原本的 local const 名稱，讓本檔其餘程式不動。
// 新增 / 異動欄位 → 改 ragicSchema.js + docs/ragic_api.md，不要在這裡重複定義。
// =====================================================================
const {
  LINE_UID_FIELD,
  Z01_FIELDS,
  Z01_STUDENT_FIELDS,
  Z01_STUDENTS_SUBTABLE_ID,
  Z02_FIELDS,
  FIELD,
  getTrueRagicLineUid,
} = require('../config/ragicSchema');

// 向後相容別名（本檔多處仍以這兩個名稱引用）
const Z01_LINE_UID_FIELD = LINE_UID_FIELD.Z01;
const H01_LINE_UID_FIELD = LINE_UID_FIELD.H01;

/**
 * 把 caller 給的 payload（key 可能是中文欄位名或 Field ID）統一翻譯成 Field ID 為 key。
 * - 純數字字串視為 Field ID，原樣保留。
 * - 中文欄位名查 nameToFid 表後改用 Field ID。
 * - 未知 key 會 warn 並丟棄（避免 Ragic 因不識別欄位整筆寫入失敗）。
 */
function toFieldIdPayload(data, nameToFid, formLabel) {
  const out = {};
  for (const [key, value] of Object.entries(data || {})) {
    if (/^\d+$/.test(key)) {
      out[key] = value;
      continue;
    }
    const fid = nameToFid[key];
    if (fid) {
      out[fid] = value;
    } else {
      console.warn(`[Ragic] ${formLabel} 未知欄位 "${key}"，已忽略（請對照 docs/ragic_api.md）`);
    }
  }
  return out;
}

// Z01：依手機查詢家長（用 Ragic 的 where 語法做精確過濾，Field ID 1001100）
async function getParentByPhone(phone) {
  // naming: 'EID' —— 讓回應的 key 是數字欄位 ID 而不是中文欄位名。
  //
  // 少了它，回應長成 { '家教系統uid': 'Uxxx' }，而 getTrueRagicLineUid 只讀
  // record[1006846]（刻意只認數字 ID，不 fallback 中文名，避免 schema drift 誤認）。
  // 兩者對不上的結果是：這支函式拿回來的每一筆，line_uid 都是空字串。
  //
  // 後果不只是 log 上那句「Z01 LINE UID 尚未回寫」（實測 479/479 其實都寫好了），
  // 而是所有依賴 mapped.line_uid 的判斷全部失效 —— 包含「這支電話已綁到別的
  // LINE 帳號」那道衝突檢查，它從上線起就沒有擋過任何一次。
  //
  // shadow/pull 路徑本來就帶 EID（ragic_z01_shadow 有 1,369 筆數字 key），
  // 也就是同一個讀取器在那邊一直是正常的。錯的只有這兩支直接查詢。
  const data = await query(process.env.RAGIC_FORM_Z01, {
    where: `${FIELD.Z01.PHONE},eq,${phone}`,
    naming: 'EID',
  });
  const records = Object.values(data);
  return records[0] || null;
}

/**
 * Z01：依家教系統uid（LINE 登入綁定 UID）查詢家長
 * - LIFF 端拿到 id_token → verify 後得到 lineUid (sub) → 用此查 Z01
 * - 找不到回 null，由 caller 決定接下來走「手機綁定」或「需註冊」流程
 */
async function getParentByLineUid(lineUid) {
  if (!lineUid) return null;
  // naming: 'EID'：理由同 getParentByPhone —— 不帶的話 record[1006846] 永遠
  // undefined，這支函式明明是「用 UID 查」，回來的物件卻讀不出 UID。
  const data = await query(process.env.RAGIC_FORM_Z01, {
    where: `${Z01_LINE_UID_FIELD},eq,${lineUid}`,
    naming: 'EID',
  });
  const records = Object.values(data);
  return records[0] || null;
}

/**
 * Z01：把 LINE UID 回填到既有家長記錄（用 Field ID 1006846 寫入）
 * - ragicRecordId：Z01 該筆 record 的 _ragicId（必填，沒有就無法 PATCH 既有列）
 * - lineUid：LIFF 驗證後得到的 sub
 * - 不會建立新筆；找不到 ragicRecordId 時 caller 應改用 upsertParent
 */
async function bindParentLineUidToRagic({ ragicRecordId, lineUid }) {
  if (!ragicRecordId) throw new Error('ragicRecordId 必填');
  if (!lineUid) throw new Error('lineUid 必填');
  await ragicWriter.writeField(
    'Z01',
    ragicRecordId,
    Z01_LINE_UID_FIELD,
    lineUid,
    'system',
    'bindParentLineUidToRagic'
  );
  _cacheInvalidate('z01:');
  return { ok: true };
}

async function postRagicStrict(formPath, payload, options = {}) {
  try {
    return await ragicWriter.postFormPath(formPath, payload, {
      actor: 'system',
      source: 'postRagicStrict',
      includeResponseMetadata: options.includeResponseMetadata === true,
    });
  } catch (err) {
    throw _normalizeRagicError(err);
  }
}

// Z01：回寫家長資料（key 可用中文欄位名或 Field ID，內部統一翻譯成 Field ID）
async function upsertParent(parentData, ragicRecordId = null) {
  try {
    const payload = toFieldIdPayload(parentData, Z01_FIELDS, 'Z01');
    const base = ragicRecordId
      ? _recordPath(process.env.RAGIC_FORM_Z01, ragicRecordId)
      : process.env.RAGIC_FORM_Z01;
    await ragicWriter.postFormPath(base, payload, {
      actor: 'system',
      source: 'upsertParent',
    });
    _cacheInvalidate('z01:');
  } catch (err) {
    console.error('[Ragic] upsertParent failed:', err.message);
  }
}

async function upsertParentStrict(parentData, ragicRecordId = null, options = {}) {
  const payload = toFieldIdPayload(parentData, Z01_FIELDS, 'Z01');
  const payloadLineUid = _extractLineUidFromPayload(payload);
  if (payloadLineUid || !ragicRecordId) {
    payload[FIELD.Z01.LINE_UID] = _assertRealLineUidForZ01(payloadLineUid, 'upsertParentStrict');
  }
  const base = ragicRecordId
    ? _recordPath(process.env.RAGIC_FORM_Z01, ragicRecordId)
    : process.env.RAGIC_FORM_Z01;
  const raw = await postRagicStrict(base, payload, options);
  _cacheInvalidate('z01:');
  return raw;
}

function _realLineUidForZ01(lineUid) {
  const uid = String(lineUid || '').trim();
  if (!uid) return '';
  if (uid.startsWith('demo:') || uid.startsWith('DEMOTEST_')) return '';
  return uid;
}

function _assertRealLineUidForZ01(lineUid, context = 'Z01 write') {
  const uid = _realLineUidForZ01(lineUid);
  if (uid) return uid;
  const err = new Error(`${context}: 缺少有效 LINE UID，已拒絕寫入 Ragic Z01`);
  err.code = 'PARENT_LINE_UID_REQUIRED';
  throw err;
}

function _extractLineUidFromPayload(payloadByFieldId = {}) {
  return payloadByFieldId[FIELD.Z01.LINE_UID] || payloadByFieldId[Z01_LINE_UID_FIELD] || '';
}

function _assertNoZ01LineUidConflict(record, lineUid, context = 'Z01 write') {
  const mapped = mapZ01Parent(record);
  if (mapped?.line_uid && mapped.line_uid !== lineUid) {
    const err = new Error(`${context}: Ragic Z01 已綁定其他 LINE UID，拒絕覆蓋`);
    err.code = 'PARENT_LINE_UID_MISMATCH';
    throw err;
  }
}

/**
 * 將 Z01 record 主表轉成本地 parent 欄位形狀。
 * 一般 profile 欄位可容忍 Ragic 回傳中文顯示名；LINE UID 是例外，只能
 * 讀數字 Field ID 1006846，不得以中文欄名或任何舊欄位 fallback。
 */
function mapZ01Parent(record) {
  if (!record) return null;
  const get = (...keys) => {
    for (const k of keys) {
      if (record[k] != null && String(record[k]).trim() !== '') return String(record[k]).trim();
    }
    return '';
  };
  return {
    ragic_record_id: record._ragicId || record['_ragicId'] || null,
    name:             get(FIELD.Z01.PARENT_NAME, '家長姓名'),
    phone:            get(FIELD.Z01.PHONE, '(報)行動電話'),
    gender:           get(FIELD.Z01.GENDER, '(報)性別'),
    email:            get(FIELD.Z01.EMAIL, '(報)Email'),
    primary_venue_id: get(FIELD.Z01.VENUE, '館別'),
    identity:         get(FIELD.Z01.IDENTITY, '(報)身分'),
    home_phone:       get(FIELD.Z01.HOME_PHONE, '住家電話'),
    home_address:     get(FIELD.Z01.HOME_ADDRESS, '住家地址'),
    line_id:          get(FIELD.Z01.LINE_ID, 'LINE ID'),
    line_uid:         getTrueRagicLineUid(record),
  };
}

/**
 * 解析 Z01 record 中的子表格學員清單。
 * Ragic 對子表格的回傳形狀並非穩定一致，至少觀察到三種：
 *   (a) record[<subtable_id>] 是 object：{ "<rowKey>": { fid: value, ... } }
 *   (b) record[<subtable_id>] 是 array：[ { fid: value }, ... ]
 *   (c) 直接把子表格欄位放到第一層 record 上（單列子表格時）
 * 任一狀況都要能解出來；解不出來時回 []，由 caller 決定容錯。
 */
function parseZ01Students(record, { rawIdNumber = false } = {}) {
  if (!record || typeof record !== 'object') return [];

  const subtable =
    record._subtable_1001119 ||
    record['1001119'] ||
    record['學員資料'] ||
    record['項次'] ||
    null;

  const rows = Array.isArray(subtable)
    ? subtable.map((row, index) => ({ row, rowKey: String(index) }))
    : (subtable && typeof subtable === 'object'
        ? Object.entries(subtable).map(([rowKey, row]) => ({ row, rowKey }))
        : []);

  const pick = (row, keys, raw = false) => {
    for (const key of keys) {
      const value = row?.[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        return raw ? String(value) : String(value).trim();
      }
    }
    return '';
  };

  const normalizeDate = (value) => {
    const s = String(value || '').trim();
    if (!s) return '';
    // Ragic 實際回傳常見 yyyy/MM/dd；DB date 可吃 yyyy-MM-dd。
    const m = s.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
    if (!m) return s;
    return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
  };

  return rows.map(({ row, rowKey }) => {
    const name = pick(row, ['1001115', '學員姓名']);
    const idNumber = pick(row, ['1001118', '身分證字號'], rawIdNumber);
    return {
      row_key: rowKey,
      name,
      birth_date: normalizeDate(pick(row, ['1001116', '出生年月日'])),
      gender: pick(row, ['1001117', '(學)性別', '學(性別)']),
      id_number: rawIdNumber ? idNumber : idNumber.toUpperCase(),
      blood_type: pick(row, ['1001880', '血型']),
      student_code: pick(row, ['1001132', '學員編號']),
      registered_phone: pick(row, ['1004090', '登記電話']),
      // 保留子表 ID 給來源列操作，但不能拿來比對／寫入本地的 Z02 連結。
      ragic_id_namespace: 'Z01_SUBTABLE',
      ragic_record_id: pick(row, ['_ragicId', 'ragicId']),
    };
  }).filter((s) => s.name);
}

function _normalizeRagicDate(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  const m = s.match(/^(\d{4})[\/-](\d{1,2})[\/-](\d{1,2})/);
  if (!m) return s;
  return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`;
}

/**
 * 將 Z02 學員主檔 record 轉成本地 students 欄位形狀。
 * 用於註冊/綁定後的嚴格刷新：Z01 的 linked 子表可能短暫延遲，
 * 因此直接以 Z02「(報)行動電話」重拉學員鏡射。
 */
function mapZ02Student(record) {
  if (!record) return null;
  const get = (...keys) => {
    for (const k of keys) {
      if (record[k] != null && String(record[k]).trim() !== '') return String(record[k]).trim();
    }
    return '';
  };
  const name = get(FIELD.Z02.NAME, '學員姓名');
  if (!name) return null;
  return {
    name,
    birth_date: _normalizeRagicDate(get(FIELD.Z02.BIRTH_DATE, '出生年月日')),
    gender: get(FIELD.Z02.GENDER, '學(性別)'),
    id_number: get(FIELD.Z02.ID_NUMBER, '身分證字號').toUpperCase(),
    blood_type: get(FIELD.Z02.BLOOD_TYPE, '血型'),
    student_code: get(FIELD.Z02.STUDENT_CODE, '學員編號'),
    ragic_id_namespace: 'Z02',
    ragic_record_id: record._ragicId || record.ragicId || null,
  };
}

/**
 * parseZ01Students 的「原始值」版本——供 Z03 人工整理表使用，刻意不做
 * normalizeDate（不轉 yyyy-MM-dd）、不做 toUpperCase（身分證字號原樣），
 * 讓人工看到 Ragic 裡實際存的字串去判斷要怎麼修正。子表格三種形狀的解析邏輯
 * 與 parseZ01Students 相同（無法共用 helper，因為 pick/normalizeDate 是該函式的區域變數）。
 */
function parseZ01StudentsRaw(record) {
  if (!record || typeof record !== 'object') return [];

  const subtable =
    record._subtable_1001119 ||
    record['1001119'] ||
    record['學員資料'] ||
    record['項次'] ||
    null;

  const rows = Array.isArray(subtable)
    ? subtable.map((row, index) => ({ row, rowKey: String(index) }))
    : (subtable && typeof subtable === 'object'
        ? Object.entries(subtable).map(([rowKey, row]) => ({ row, rowKey }))
        : []);

  const pickRaw = (row, keys) => {
    for (const key of keys) {
      const value = row?.[key];
      if (value !== undefined && value !== null && String(value).trim() !== '') {
        return String(value).trim();
      }
    }
    return '';
  };

  // Keep every source row, including blank template/error rows. Z03 is the
  // staging/audit plane; dropping a row here would make the fetched Ragic
  // payload impossible to reconcile later. Canonical student import can still
  // choose only rows with a valid name through parseZ01Students().
  return rows.map(({ row, rowKey }) => ({
    seq_raw:              pickRaw(row, ['1001120', '項次']) || rowKey,
    student_status_raw:   pickRaw(row, ['1002178', '學員身分']),
    name_raw:             pickRaw(row, ['1001115', '學員姓名']),
    birth_date_raw:       pickRaw(row, ['1001116', '出生年月日']),
    gender_raw:           pickRaw(row, ['1001117', '(學)性別', '學(性別)']),
    id_number_raw:        pickRaw(row, ['1001118', '身分證字號']),
    blood_type_raw:       pickRaw(row, ['1001880', '血型']),
    age_raw:              pickRaw(row, ['1001330', '歲數']),
    student_code_raw:     pickRaw(row, ['1001132', '學員編號']),
    registered_phone_raw: pickRaw(row, ['1004090', '登記電話']),
  }));
}

// 男/女 → 生理男/生理女。Ragic Z02「學(性別)」「(報)性別」與 Z01 子表性別均為「選項欄位」，
// 只接受「生理男/生理女」，送「男/女」會被當無效值而落空。
function _toPhysGender(g) {
  const v = String(g || '').trim();
  if (!v) return '';
  if (v.startsWith('生理')) return v;
  if (['男', 'M', 'Male', 'male'].includes(v)) return '生理男';
  if (['女', 'F', 'Female', 'female'].includes(v)) return '生理女';
  // 不願透露：統一為 Ragic 選項值「不方便透漏」（注意是「漏」非「露」）。
  if (v.includes('不方便') || v.includes('不便') || v.includes('不願') || v.includes('不透')) return '不方便透漏';
  return v;
}

// 組 Z02 學員主檔 payload。
//
// 為什麼學員要寫 Z02 而非 Z01 子表：
// Z01 is the source sheet; its student-code formula runs before Z02 readback.
async function createParentWithStudentsInRagic({ parent, students = [], lineUid }) {
  if (!parent || !parent.phone) throw new Error('parent.phone 必填');
  lineUid = _assertRealLineUidForZ01(lineUid, 'createParentWithStudentsInRagic');
  // Validate the entire requested family before creating an upstream parent.
  // Missing business fields require correction, never fabricated placeholders.
  const seenStudentIds = new Set();
  for (const student of students) {
    const id = validateNewSourceStudent(student);
    if (seenStudentIds.has(id)) throw Object.assign(new Error('學員身分資料重複，請核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
    seenStudentIds.add(id);
    if (await findZ02ForSourceStudent(student, null, id)) throw Object.assign(new Error('學員已有來源資料，請核對既有家庭'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
  }

  const payload = {
    [FIELD.Z01.PARENT_NAME]:   parent.name || '',
    [FIELD.Z01.PHONE]:         parent.phone,
    [FIELD.Z01.LINE_UID]:      lineUid,
    // Ragic Z01 必填欄位（不送會被擋 status:INVALID）：身分 / 館別 / line對話網址。
    // 場館在報名時才選定，註冊階段先放「待補登」placeholder（Ragic 接受自由文字）。
    // 館別需送「名稱」而非代碼（venueLabel 轉換），否則 Ragic 不認得 → 為必填 INVALID。
    [FIELD.Z01.IDENTITY]:      parent.identity || '一般身分',
    [FIELD.Z01.VENUE]:         (await venueLabel(parent.primary_venue_id)) || '待補登',
    [FIELD.Z01.LINE_CHAT_URL]: '待補登',
  };
  if (parent.gender) payload[FIELD.Z01.GENDER] = _toPhysGender(parent.gender);
  if (parent.email)  payload[FIELD.Z01.EMAIL]  = parent.email;

  // Create parent, then append source rows; retries reconcile confirmed identities.
  const data = await ragicWriter.createRecord(
    'Z01',
    payload,
    'system',
    'createParentWithStudentsInRagic'
  );
  _cacheInvalidate('z01:');

  // 嘗試從常見三種位置抽 record id
  let ragicRecordId = data.ragicId || data._ragicId || null;
  if (!ragicRecordId && data.data && typeof data.data === 'object') {
    const firstKey = Object.keys(data.data)[0];
    ragicRecordId = firstKey || null;
  }

  let studentRecordIds = [];
  try {
    ({ studentRecordIds } = await syncParentStudentsStrict({ parent: { ...parent, line_uid: lineUid }, students, ragicRecordId }));
  } catch (err) {
    // A timed-out append may have committed: preserve the parent for reconciliation.
    _cacheInvalidate('z01:');
    throw err;
  }

  return { ragicRecordId, studentRecordIds, raw: data };
}

// Z01 owns the student subtable; Z02 is generated from it. Never synthesize its code.
// Leave confirmed/uncertain upstream writes in place: retry reconciles by identity.
function validateNewSourceStudent(student = {}) {
  const id = normalizeStudentIdNumber(student?.id_number);
  const missing = [['姓名', student?.name], ['生日', student?.birth_date], ['性別', student?.gender], [STUDENT_ID_LABEL, id]]
    .filter(([, value]) => !String(value || '').trim()).map(([label]) => label);
  if (missing.length) throw Object.assign(new Error('請補齊學員：' + missing.join('、')), { code: 'RAGIC_VALIDATION_ERROR' });
  if (!isValidStudentIdNumber(id)) throw Object.assign(new Error(STUDENT_ID_FORMAT_ERROR), { code: 'RAGIC_VALIDATION_ERROR' });
  return id;
}

async function syncParentStudentsStrict({ parent, students = [], ragicRecordId }) {
  if (!ragicRecordId) throw Object.assign(new Error('缺少家長同步連結'), { code: 'PARENT_RAGIC_RECORD_REQUIRED' });
  const before = await getParentRecordByRagicId(ragicRecordId);
  if (!before) throw Object.assign(new Error('無法確認家長資料'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
  const phone = String(parent.phone || '').trim();
  if (!phone || String(before[FIELD.Z01.PHONE] || '').trim() !== phone) {
    throw Object.assign(new Error('家長資料不符，請核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
  }
  const remoteUid = String(before[FIELD.Z01.LINE_UID] || '').trim();
  if (remoteUid && remoteUid !== String(parent.line_uid || '').trim()) {
    throw Object.assign(new Error('家長帳號不符，請核對'), { code: 'PARENT_LINE_UID_MISMATCH' });
  }
  const list = students.filter(Boolean);
  const seen = new Set(); const payload = {}; const ids = [];
  const sourceRows = parseZ01Students(before, { rawIdNumber: true });
  for (const student of list) {
    const id = normalizeStudentIdNumber(student.id_number);
    const matches = id ? sourceRows.filter(row => normalizeStudentIdNumber(row.id_number) === id) : [];
    if (matches.length > 1) throw Object.assign(new Error('學員身分對應多筆來源，請人工核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
    const source = matches[0];
    if (!source) validateNewSourceStudent(student);
    if (seen.has(id)) throw Object.assign(new Error('學員身分資料重複，請核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
    seen.add(id);
    const remote = await findZ02ForSourceStudent(student, source, id);
    const remoteCode = String(remote?.[FIELD.Z02.STUDENT_CODE] || '').trim();
    const remoteId = normalizeStudentIdNumber(remote?.[FIELD.Z02.ID_NUMBER]);
    if (remote && (
      String(remote[FIELD.Z02.NAME] || '').trim() !== String(student.name).trim() ||
      String(remote[FIELD.Z02.PARENT_PHONE] || '').trim() !== phone ||
      (source?.student_code && remoteCode && remoteCode !== source.student_code) ||
      (remoteId && remoteId !== id)
    )) throw Object.assign(new Error('學員已連結其他資料，請核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
    if (source) {
      if (source.name !== String(student.name).trim()) throw Object.assign(new Error('學員姓名不符，請核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
    } else {
      // Existing Z02 without this source row needs review, never create a duplicate.
      if (remote) throw Object.assign(new Error('學員來源連結需核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
      Object.assign(payload, buildZ01StudentPayload({ ...student, id_number: id }, -(ids.length + 1), true));
    }
    ids.push({ id, student });
  }
  if (Object.keys(payload).length) {
    await ragicWriter.postFormPath(_recordPath(process.env.RAGIC_FORM_Z01, ragicRecordId), payload, {
      actor: 'system', source: 'syncParentStudentsStrict',
      params: { doFormula: true, doDefaultValue: true, doValidation: true, checkLock: true, notification: false, doWorkflow: false },
    });
    _cacheInvalidate('z01:'); _cacheInvalidate('z02:');
  }
  const after = await getParentRecordByRagicId(ragicRecordId);
  const rows = parseZ01Students(after, { rawIdNumber: true });
  const studentRecordIds = []; const studentCodes = [];
  for (const { id, student } of ids) {
    const matches = rows.filter(row => normalizeStudentIdNumber(row.id_number) === id);
    const source = matches.length === 1 ? matches[0] : null;
    const remote = source && await findZ02ForSourceStudent(student, source, id);
    const recordId = remote?._ragicId || remote?.ragicId;
    const code = String(remote?.[FIELD.Z02.STUDENT_CODE] || '').trim();
    const remoteId = normalizeStudentIdNumber(remote?.[FIELD.Z02.ID_NUMBER]);
    if (!source?.student_code || source.name !== String(student.name).trim() || !recordId ||
        code !== source.student_code || (remoteId && remoteId !== id) ||
        String(remote[FIELD.Z02.PARENT_PHONE] || '').trim() !== phone ||
        String(remote[FIELD.Z02.NAME] || '').trim() !== source.name) {
      throw Object.assign(new Error('學員寫入尚未確認，請稍後重試'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
    }
    studentRecordIds.push(String(recordId)); studentCodes.push(code);
  }
  return { studentRecordIds, studentCodes };
}

// Append new source rows before committing registration UID; retain them on uncertain outcomes.
async function completeParentOnRegisterInRagic({ existing, parent, students = [], lineUid, nameToWrite = '' }) {
  const ragicRecordId = existing?.ragic_record_id;
  if (!ragicRecordId) throw new Error('existing.ragic_record_id 必填');
  lineUid = _assertRealLineUidForZ01(lineUid, 'completeParentOnRegisterInRagic');

  const { studentRecordIds } = await syncParentStudentsStrict({ parent: { ...parent, line_uid: lineUid }, students, ragicRecordId });

  const payload = { [FIELD.Z01.LINE_UID]: lineUid };
  if (nameToWrite) payload[FIELD.Z01.PARENT_NAME] = nameToWrite;
  if (parent.phone && !existing.phone) payload[FIELD.Z01.PHONE] = parent.phone;
  if (parent.email  && !existing.email)  payload[FIELD.Z01.EMAIL]  = parent.email;
  if (parent.gender && !existing.gender) payload[FIELD.Z01.GENDER] = _toPhysGender(parent.gender);
  if (parent.identity && !existing.identity) payload[FIELD.Z01.IDENTITY] = parent.identity;
  if (parent.primary_venue_id && (!existing.primary_venue_id || existing.primary_venue_id === '待補登')) {
    const label = await venueLabel(parent.primary_venue_id);
    if (label) payload[FIELD.Z01.VENUE] = label;
  }
  let raw;
  try {
    raw = await upsertParentStrict(payload, ragicRecordId);
  } catch (err) {
    // Preserve source rows; retry reconciles them before the UID commit.
    _cacheInvalidate('z02:');
    throw err;
  }
  return { ragicRecordId, studentRecordIds, raw };
}

// Append verified source rows; never use row count as an upstream row id.
async function addStudentsToParentInRagic({ ragicRecordId, startIndex = 0, students = [] }) {
  if (!ragicRecordId) throw new Error('ragicRecordId 必填');
  const list = (students || []).filter((s) => s && s.name);
  if (!list.length) return { added: 0 };

  const remote = await getParentRecordByRagicId(ragicRecordId);
  if (!remote) throw Object.assign(new Error('無法確認家長資料'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
  const result = await syncParentStudentsStrict({ parent: mapZ01Parent(remote), students: list, ragicRecordId });
  return { added: result.studentRecordIds.length, ...result };
}

async function resolveParentRagicRecord(parent) {
  if (parent?.ragic_record_id) {
    console.log('[student-sync] resolveParent: DB 已存 ragic_record_id', { ragicId: parent.ragic_record_id });
    return parent.ragic_record_id;
  }
  const phone = String(parent?.phone || '').trim();
  if (!phone) {
    const err = new Error('缺少家長手機，無法定位 Ragic Z01');
    err.code = 'PARENT_PHONE_REQUIRED';
    throw err;
  }
  // 先用手機查既有家長（“先去打表單的值”）；查不到才在 Ragic 建立 Z01 家長主檔，
  // 讓「每次編輯都能同步回 Ragic」不因家長尚未入 Ragic（例如後台直建 / demo 帳號）而中斷。
  const record = await getParentByPhone(phone);
  if (record?._ragicId) {
    console.log('[student-sync] resolveParent: 以手機查到既有 Z01', { phone: maskPhone(phone), ragicId: record._ragicId });
    return record._ragicId;
  }
  console.log('[student-sync] resolveParent: Ragic 查無此家長，將新建 Z01', { phone: maskPhone(phone), name: maskName(parent?.name) });
  return await createParentRagicRecord(parent);
}

// 在 Ragic 建立家長 Z01 主檔（補齊 INVALID 必填欄位 placeholder），回傳新 record id。
async function createParentRagicRecord(parent) {
  const lineUid = _assertRealLineUidForZ01(parent?.line_uid, 'createParentRagicRecord');
  const payload = {
    [FIELD.Z01.PARENT_NAME]:   parent?.name || '',
    [FIELD.Z01.PHONE]:         String(parent?.phone || '').trim(),
    [FIELD.Z01.IDENTITY]:      parent?.identity || '一般身分',
    // 館別送「名稱」而非代碼（venueLabel 轉換），否則 Ragic「館別 為必填」INVALID。
    [FIELD.Z01.VENUE]:         (await venueLabel(parent?.primary_venue_id)) || '待補登',
    [FIELD.Z01.LINE_CHAT_URL]: '待補登',
    [FIELD.Z01.LINE_UID]:      lineUid,
  };
  if (parent?.gender) payload[FIELD.Z01.GENDER] = _toPhysGender(parent.gender);
  if (parent?.email)  payload[FIELD.Z01.EMAIL]  = parent.email;
  const data = await postRagicStrict(process.env.RAGIC_FORM_Z01, payload);
  _cacheInvalidate('z01:');
  const id = data?.ragicId || data?._ragicId
    || (data?.data && typeof data.data === 'object' && (data.data._ragicId || data.data.ragicId)) || null;
  if (!id) {
    const err = new Error('建立家長 Ragic Z01 未取得 record id');
    err.code = 'PARENT_RAGIC_CREATE_FAILED';
    throw err;
  }
  console.log('[student-sync] 已在 Ragic 新建家長 Z01', { id: String(id), name: maskName(parent?.name) });
  return String(id);
}

/**
 * 編輯家長後把完整 Z01 主檔寫回 Ragic，並自我修復「本地 ragic_record_id 已失效」的情況：
 *  1. 本地存了 record id → 先驗證該筆在 Ragic 仍存在（被後台刪除時會查無）；失效就丟棄。
 *  2. 沒有有效 id → 用手機查既有 Z01，查不到才新建（resolveParentRagicRecord 內含此邏輯）。
 *  3. 寫回完整欄位，回傳實際使用的 ragicRecordId（可能與傳入不同 → caller 應回存校正）。
 * payloadByFieldId：以 Field ID 為 key 的 Z01 欄位（caller 用 ragicParentPayload 組好）。
 */
async function syncParentProfileStrict(parent, payloadByFieldId) {
  const lineUid = _assertRealLineUidForZ01(
    parent?.line_uid || _extractLineUidFromPayload(payloadByFieldId),
    'syncParentProfileStrict'
  );
  payloadByFieldId = {
    ...payloadByFieldId,
    [FIELD.Z01.LINE_UID]: lineUid,
  };
  let ragicRecordId = parent?.ragic_record_id || null;
  if (ragicRecordId) {
    const existing = await getParentRecordByRagicId(ragicRecordId);
    if (!existing) {
      console.warn('[parent-sync] 本地 ragic_record_id 在 Ragic 查無，改以手機重新定位', {
        staleId: String(ragicRecordId), phone: maskPhone(parent?.phone),
      });
      ragicRecordId = null;
    } else {
      _assertNoZ01LineUidConflict(existing, lineUid, 'syncParentProfileStrict');
    }
  }
  if (!ragicRecordId) {
    ragicRecordId = await resolveParentRagicRecord({ ...parent, ragic_record_id: null });
    const existing = await getParentRecordByRagicId(ragicRecordId);
    if (existing) _assertNoZ01LineUidConflict(existing, lineUid, 'syncParentProfileStrict');
  }
  await upsertParentStrict(payloadByFieldId, ragicRecordId);
  return String(ragicRecordId);
}

function buildZ01StudentPayload(student, rowIndex, isNew = false) {
  if (!/^-?\d+$/.test(String(rowIndex))) throw new Error('Invalid Ragic subtable row id');
  const payload = {};
  const put = (field, value) => { payload[`${field}_${rowIndex}`] = value; };
  put(FIELD.Z01_STUDENT.NAME, student.name || '');
  if (student.birth_date) put(FIELD.Z01_STUDENT.BIRTH_DATE, formatRagicDate(student.birth_date));
  if (student.gender) put(FIELD.Z01_STUDENT.GENDER, _toPhysGender(student.gender));
  if (student.id_number) put(FIELD.Z01_STUDENT.ID_NUMBER, String(student.id_number).trim().toUpperCase());
  if (student.blood_type || isNew) put(FIELD.Z01_STUDENT.BLOOD_TYPE, student.blood_type || '不清楚');
  if (isNew) put(FIELD.Z02.STUDENT_STATUS, '01.一般生');
  // 1001132 is calculated by Ragic's source-sheet formula; never overwrite it.
  return payload;
}

async function getParentRecordByRagicId(ragicRecordId) {
  if (!ragicRecordId) return null;
  const data = await query(_recordPath(process.env.RAGIC_FORM_Z01, ragicRecordId), { naming: 'EID' });
  if (!data || typeof data !== 'object') return null;
  if (data._ragicId || data[FIELD.Z01.PHONE] || data['家長姓名']) return data;
  return Object.values(data)[0] || null;
}

function findZ01StudentRow(z01Record, student) {
  const rows = parseZ01Students(z01Record, { rawIdNumber: true });
  const code = String(student?.student_code || '').trim();
  const idNumber = normalizeStudentIdNumber(student?._match_id_number || student?.id_number);
  const byCode = code ? rows.filter((row) => row.student_code === code) : [];
  const matches = byCode.length ? byCode
    : rows.filter((row) => isValidStudentIdNumber(idNumber) && normalizeStudentIdNumber(row.id_number) === idNumber);
  return matches.length === 1 ? matches[0] : null;
}

async function updateStudentInParentSubtable({ ragicRecordId, student }) {
  if (!ragicRecordId) throw new Error('ragicRecordId 必填');
  if (!student?.name) throw new Error('student.name 必填');
  const z01Record = await getParentRecordByRagicId(ragicRecordId);
  const source = findZ01StudentRow(z01Record, student);
  if (!source) {
    throw Object.assign(new Error('學員來源列不存在，請重新同步'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
  }
  const rowIndex = source.row_key;
  const id = normalizeStudentIdNumber(student.id_number);
  const changeId = isValidStudentIdNumber(id) && id !== normalizeStudentIdNumber(source.id_number);
  console.log('[student-sync] Z01 子表格：比對到既有列 → 更新', { ragicRecordId, rowIndex, student: maskName(student?.name) });
  const raw = await postRagicStrict(
    _recordPath(process.env.RAGIC_FORM_Z01, ragicRecordId),
    buildZ01StudentPayload(changeId ? student : { ...student, id_number: undefined }, rowIndex)
  );
  _cacheInvalidate('z01:');
  return { rowIndex, raw, sourceIdNumber: source.id_number };
}

// Z02：依身分證字號查詢學員（必須用 where=<fid>,eq,... 才能精確過濾）
async function getStudentByIdNumber(idNumber) {
  const data = await query(process.env.RAGIC_FORM_Z02, { naming: 'EID', where: `${FIELD.Z02.ID_NUMBER},eq,${idNumber}` });
  const records = Object.values(data);
  if (records.length > 1) throw Object.assign(new Error('學員身分對應多筆來源，請人工核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
  return records[0] || null;
}

// Ragic 的 eq 用來源實際字串。已知舊寫法與正規化寫法都查，兩筆不同來源要人工確認。
async function getStudentByIdSpellings(...values) {
  let match = null;
  for (const value of new Set(values.filter(Boolean).map(String))) {
    const row = await getStudentByIdNumber(value);
    if (!row) continue;
    if (match && String(row._ragicId || row.ragicId || '') !== String(match._ragicId || match.ragicId || '')) {
      throw Object.assign(new Error('學員身分對應多筆來源，請人工核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
    }
    match = row;
  }
  return match;
}

async function findZ02ForSourceStudent(student, source, id) {
  const remote = await getStudentByIdSpellings(source?.id_number, student.id_number, id);
  const linkedId = String(student.ragic_record_id || '').trim();
  if (linkedId) {
    const linked = remote || await getStudentRecordByRagicId(linkedId);
    if (!linked || String(linked._ragicId || linked.ragicId || '') !== linkedId) {
      throw Object.assign(new Error('既有學員連結無法確認'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
    }
    return linked;
  }
  const code = source?.student_code || student.student_code;
  return remote || (code ? await getStudentByCode(code) : null);
}

async function getStudentRecordByRagicId(ragicRecordId) {
  if (!ragicRecordId) return null;
  const data = await query(_recordPath(process.env.RAGIC_FORM_Z02, ragicRecordId), { naming: 'EID' });
  if (!data || typeof data !== 'object') return null;
  if (data._ragicId || data[FIELD.Z02.NAME] || data['學員姓名']) return data;
  return Object.values(data)[0] || null;
}

// Z02：依家長手機重拉該家庭學員主檔。註冊/綁定後的嚴格刷新使用，
// 避免 Z01 linked 子表尚未即時展開時，本地 students 被誤刷成空。
async function getStudentsByParentPhone(phone) {
  if (!phone) return [];
  const data = await query(process.env.RAGIC_FORM_Z02, {
    where: `${FIELD.Z02.PARENT_PHONE},eq,${phone}`,
  });
  return Object.values(data).map(mapZ02Student).filter(Boolean);
}

async function getStudentByCode(studentCode) {
  if (!studentCode) return null;
  const data = await query(process.env.RAGIC_FORM_Z02, { naming: 'EID', where: `${FIELD.Z02.STUDENT_CODE},eq,${studentCode}` });
  const records = Object.values(data);
  if (records.length > 1) throw Object.assign(new Error('學員編號對應多筆來源，請人工核對'), { code: 'STUDENT_ID_NUMBER_EXISTS' });
  return records[0] || null;
}

// Z02：回寫學員資料（key 可用中文欄位名或 Field ID，內部統一翻譯成 Field ID）
async function upsertStudent(studentData, ragicRecordId = null) {
  try {
    const payload = toFieldIdPayload(studentData, Z02_FIELDS, 'Z02');
    const base = ragicRecordId
      ? _recordPath(process.env.RAGIC_FORM_Z02, ragicRecordId)
      : process.env.RAGIC_FORM_Z02;
    await ragicWriter.postFormPath(base, payload, {
      actor: 'system',
      source: 'upsertStudent',
    });
    _cacheInvalidate('z02:');
  } catch (err) {
    console.error('[Ragic] upsertStudent failed:', err.message);
  }
}

async function upsertStudentStrict(studentData, ragicRecordId = null) {
  const payload = toFieldIdPayload(studentData, Z02_FIELDS, 'Z02');
  const base = ragicRecordId
    ? _recordPath(process.env.RAGIC_FORM_Z02, ragicRecordId)
    : process.env.RAGIC_FORM_Z02;
  const raw = await postRagicStrict(base, payload);
  _cacheInvalidate('z02:');
  return raw;
}

async function buildZ02StudentPayload({ parent, student, setIdentity = false }) {
  // Z02 必填欄位（缺一會 INVALID 202、整筆寫不進去），與 _buildZ02RegistrationPayload 對齊：
  //   - 學員編號由 Ragic 產生；本地已有編號才傳送，空值不覆寫。
  //   - 血型：未填以「不清楚」placeholder（Ragic 接受的選項值）
  //   - (報)身分：家長身分，預設「一般身分」
  const idnum = student.id_number ? String(student.id_number).toUpperCase() : '';
  const payload = {
    [FIELD.Z02.NAME]: student.name || '',
    // 「學員身分」(1002178) 是身分「類別」欄（01.一般生…），不是啟用/停用狀態欄。
    //   只在「首次建立 Z02」時設一次（setIdentity=true）；既有紀錄一律不寫此欄，
    //   避免家長端編輯/同步把 Ragic 端的身分類別覆蓋掉（過去 bug：寫入「啟用/停用」）。
    [FIELD.Z02.GENDER]: _toPhysGender(student.gender),
    [FIELD.Z02.BIRTH_DATE]: formatRagicDate(student.birth_date),
    [FIELD.Z02.ID_NUMBER]: idnum,
    ...(String(student.student_code || '').trim() ? { [FIELD.Z02.STUDENT_CODE]: student.student_code } : {}),
    [FIELD.Z02.BLOOD_TYPE]: student.blood_type || '不清楚',  // Z02 必填
    [FIELD.Z02.VENUE]: await venueLabel(parent.primary_venue_id),  // 送名稱而非代碼
    [FIELD.Z02.PARENT_PHONE]: parent.phone || '',
    [FIELD.Z02.PARENT_ACCOUNT]: parent.phone || '',
    [FIELD.Z02.PARENT_NAME]: parent.name || '',
    [FIELD.Z02.PARENT_GENDER]: _toPhysGender(parent.gender),
    [FIELD.Z02.PARENT_IDENTITY]: parent.identity || '一般身分', // (報)身分 必填
    [FIELD.Z02.PARENT_EMAIL]: parent.email || '',
  };
  if (setIdentity) payload[FIELD.Z02.STUDENT_STATUS] = '01.一般生';
  return payload;
}

async function upsertZ02ForParentStudent({ parent, student, sourceIdNumber }) {
  let z02Record = null;
  let matchedBy = null;
  if (student.ragic_record_id) {
    z02Record = await getStudentRecordByRagicId(student.ragic_record_id);
    if (!z02Record) throw Object.assign(new Error('既有學員連結無法確認'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
    matchedBy = 'ragic_record_id';
  } else if (student.student_code) {
    z02Record = await getStudentByCode(student.student_code);
    if (z02Record) matchedBy = 'student_code';
  }
  if (!z02Record) {
    const matchIdNumber = student._match_id_number || student.id_number;
    const normalized = normalizeStudentIdNumber(matchIdNumber);
    if (isValidStudentIdNumber(normalized)) {
      z02Record = await getStudentByIdSpellings(
        normalizeStudentIdNumber(sourceIdNumber) === normalized ? sourceIdNumber : null,
        matchIdNumber, normalized
      );
      if (z02Record) matchedBy = 'id_number';
    }
  }

  const parentPhone = String(parent?.phone || '').trim();
  const targetIdNumber = normalizeStudentIdNumber(student.id_number);
  const recordId = z02Record?._ragicId || z02Record?.ragicId || null;
  if (isValidStudentIdNumber(targetIdNumber)) {
    const existingByTargetId = await getStudentByIdSpellings(
      normalizeStudentIdNumber(sourceIdNumber) === targetIdNumber ? sourceIdNumber : null,
      student.id_number, targetIdNumber
    );
    const existingTargetRecordId = existingByTargetId?._ragicId || existingByTargetId?.ragicId || null;
    if (existingByTargetId && (!recordId || String(existingTargetRecordId || '') !== String(recordId))) {
      const e = new Error(`身分證字號 ${targetIdNumber} 已被其他學員使用`);
      e.code = 'STUDENT_ID_NUMBER_EXISTS';
      e.idNumber = targetIdNumber;
      throw e;
    }
  }

  if (z02Record) {
    const exName = String(z02Record[FIELD.Z02.NAME] || z02Record['學員姓名'] || '').trim();
    const exPhone = String(z02Record[FIELD.Z02.PARENT_PHONE] || z02Record['(報)行動電話'] || '').trim();
    if (matchedBy === 'ragic_record_id' && exPhone && exPhone !== parentPhone) {
      const e = new Error(`學員資料已連結其他家庭，無法由目前帳號修改`);
      e.code = 'STUDENT_ID_NUMBER_EXISTS';
      e.idNumber = targetIdNumber || '';
      throw e;
    }
    if (matchedBy === 'ragic_record_id') {
      // 本地已保存的 Ragic record id 視為同一位學員；姓名可由本次編輯更新。
    } else {
    const sameStudent = !exName || exName === String(student.name || '').trim();
    const unboundOrSameParent = !exPhone || exPhone === parentPhone;
    if (!sameStudent || !unboundOrSameParent) {
      const e = new Error(`身分證字號 ${targetIdNumber || student.student_code || ''} 已被其他學員使用`);
      e.code = 'STUDENT_ID_NUMBER_EXISTS';
      e.idNumber = targetIdNumber || '';
      throw e;
    }
    }
  }
  // 只有 Ragic 端尚無此學員時才算「首次建立」→ 設一次身分類別「01.一般生」；
  //   既有紀錄一律不碰「學員身分」欄（避免覆蓋身分類別）。
  if (!z02Record) return (await createStudentZ01Z02Strict({ parent, student })).z02;
  const setIdentity = false;
  const payload = await buildZ02StudentPayload({ parent, student, setIdentity });
  const storedId = normalizeStudentIdNumber(z02Record[FIELD.Z02.ID_NUMBER]);
  if (!isValidStudentIdNumber(targetIdNumber) || storedId === targetIdNumber) delete payload[FIELD.Z02.ID_NUMBER];
  if (!recordId) throw Object.assign(new Error('既有學員來源缺少 record id'), { code: 'RAGIC_UNCONFIRMED_WRITE' });
  const raw = await upsertStudentStrict(payload, recordId);
  return { ragicRecordId: recordId, raw };
}

// New students must be created through Z01, then confirmed in generated Z02.
async function createStudentZ01Z02Strict({ parent, student }) {
  const lineUid = _assertRealLineUidForZ01(parent?.line_uid, 'createStudentZ01Z02Strict');
  const ragicRecordId = await resolveParentRagicRecord(parent);
  const result = await syncParentStudentsStrict({ parent: { ...parent, line_uid: lineUid }, students: [student], ragicRecordId });
  return { z01: null, z02: { ragicRecordId: result.studentRecordIds[0], studentCode: result.studentCodes[0] }, parentRagicRecordId: ragicRecordId };
}

async function updateStudentZ01Z02Strict({ parent, student }) {
  const lineUid = _assertRealLineUidForZ01(parent?.line_uid, 'updateStudentZ01Z02Strict');
  const ragicRecordId = await resolveParentRagicRecord(parent);
  const existing = await getParentRecordByRagicId(ragicRecordId);
  if (existing) _assertNoZ01LineUidConflict(existing, lineUid, 'updateStudentZ01Z02Strict');
  await upsertParentStrict({ [FIELD.Z01.LINE_UID]: lineUid }, ragicRecordId);
  let sourceIdNumber;
  try {
    ({ sourceIdNumber } = await updateStudentInParentSubtable({ ragicRecordId, student }));
  } catch (err) {
    console.warn('[student-sync] Z01 子表更新略過（非致命，靠 Z02 連動帶出）:', err.message);
  }
  const z02 = await upsertZ02ForParentStudent({ parent, student, sourceIdNumber });
  return { z01: null, z02, parentRagicRecordId: ragicRecordId };
}

async function updateStudentFromZ03Strict({ parent, student }) {
  if (!parent?.ragic_record_id) {
    const err = new Error('Z03 寫回學員資料需要既有 Z01 Ragic record id');
    err.code = 'PARENT_RAGIC_RECORD_REQUIRED';
    throw err;
  }
  const ragicRecordId = String(parent.ragic_record_id);
  let sourceIdNumber;
  try {
    ({ sourceIdNumber } = await updateStudentInParentSubtable({ ragicRecordId, student }));
  } catch (err) {
    console.warn('[student-sync] Z03 Z01 子表更新略過（非致命，靠 Z02 連動帶出）:', err.message);
  }
  const z02 = await upsertZ02ForParentStudent({ parent, student, sourceIdNumber });
  return { z01: null, z02, parentRagicRecordId: ragicRecordId };
}

// DEPRECATED：家長端已不再提供「停用」；移除/轉出一律由櫃台在 Ragic 端處理。
// 保留簽名以防舊呼叫端；現已不再寫入「學員身分」狀態欄（upsertZ02ForParentStudent
// 對既有紀錄不碰該欄），故即使被呼叫也不會再覆蓋身分類別。
async function deactivateStudentZ02Strict({ parent, student }) {
  const lineUid = _assertRealLineUidForZ01(parent?.line_uid, 'deactivateStudentZ02Strict');
  const ragicRecordId = await resolveParentRagicRecord(parent);
  const existing = await getParentRecordByRagicId(ragicRecordId);
  if (existing) _assertNoZ01LineUidConflict(existing, lineUid, 'deactivateStudentZ02Strict');
  await upsertParentStrict({ [FIELD.Z01.LINE_UID]: lineUid }, ragicRecordId);
  const z02 = await upsertZ02ForParentStudent({ parent, student });
  return { z02, parentRagicRecordId: ragicRecordId };
}

module.exports = {
  normalizeGender: _toPhysGender,
  FIELD,
  Z01_FIELDS,
  Z01_STUDENT_FIELDS,
  Z01_STUDENTS_SUBTABLE_ID,
  Z02_FIELDS,
  Z01_LINE_UID_FIELD,
  H01_LINE_UID_FIELD,
  toFieldIdPayload,
  getActiveCoaches,
  getCounterStaff,
  getAllStaff,
  getAllStaffWithFreshness,
  getAllStaffWithIntegrityAndFreshness,
  getAllStaffChangedSinceWithFreshness,
  getAllStaffCoefficientRows,
  getAllStaffCoefficientRowsRaw,
  getActiveVenues,
  getActiveVenuesWithFreshness,
  getAllParents,
  getAllParentsWithIntegrity,
  getAllParentsWithIntegrityAndFreshness,
  getAllParentsChangedSinceWithFreshness,
  checkZ01SchemaDrift,
  fetchZ01DefinitionFresh,
  formatRagicDateTime: _formatRagicDateTime,
  queryAllPagedWithFreshness,
  queryAllPagedWithIntegrityAndFreshness,
  getRecordByRagicId,
  isCanaryRecord,
  filterCanaryRecords,
  probeForm,
  fetchPage,
  getParentByPhone,
  getParentByLineUid,
  bindParentLineUidToRagic,
  upsertParent,
  upsertParentStrict,
  getParentRecordByRagicId,
  syncParentProfileStrict,
  venueLabel,
  mapZ01Parent,
  parseZ01Students,
  parseZ01StudentsRaw,
  mapZ02Student,
  createParentWithStudentsInRagic,
  syncParentStudentsStrict,
  completeParentOnRegisterInRagic,
  addStudentsToParentInRagic,
  resolveParentRagicRecord,
  updateStudentInParentSubtable,
  getStudentByIdNumber,
  getStudentsByParentPhone,
  getStudentByCode,
  upsertStudent,
  upsertStudentStrict,
  createStudentZ01Z02Strict,
  updateStudentZ01Z02Strict,
  updateStudentFromZ03Strict,
  deactivateStudentZ02Strict,
};
