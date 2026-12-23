/**
 * Admin Phase 3 後台 JWT 驗證 middleware
 * - Token 簽發於 routes/admin/auth.js（POST /api/admin/auth/login）
 * - payload 至少含 { sub, username, name, role（BACKOFFICE_ROLES 之一）, venue_ids }
 * - 前端把 token 寫進 localStorage 後，由 client.js interceptor 帶 Authorization: Bearer
 *
 * 安全規則：
 * - JWT_SECRET 為必要 env。production (NODE_ENV=production) 缺少時直接 throw，
 *   server 啟動就會 crash，避免靜默 fallback 到弱 secret 造成 token 偽造。
 * - 非 production 才允許用一個帶警告的開發用 fallback，且每次使用都會 log。
 */
const jwt = require('jsonwebtoken');
const { cleanVenueList } = require('../services/coachVenueScope');
const { selectedZoneVenueIds } = require('../services/adminZoneScope');

const IS_PROD = process.env.NODE_ENV === 'production';
const DEV_FALLBACK_SECRET = '__DEV_ONLY_admin_jwt_fallback__';
// 後台共用角色裁判。所有受保護的 admin route 都必須先通過 requireAdminAuth，
// 場館範圍再由 getScopedVenueIds / isVenueInScope 統一判定；manager 不是全館 admin。
// 能登入後台的角色以 constants/roles 的 backoffice 旗標為準。
const { BACKOFFICE_ROLES } = require('../constants/roles');
const { hasStaffCookie, isSameSite } = require('../bootstrap/daosAuth');

let warnedFallback = false;
function getSecret() {
  const secret = process.env.JWT_SECRET;
  if (secret && secret.length >= 16) return secret;
  if (IS_PROD) {
    throw new Error(
      '[adminAuth] JWT_SECRET 未設定（或長度 < 16）。production 環境拒絕使用 fallback secret，' +
      '請在 Replit Secrets 設定 JWT_SECRET 後再啟動。'
    );
  }
  if (!warnedFallback) {
    console.warn('[adminAuth] WARNING: JWT_SECRET 未設定，目前使用開發用 fallback secret（僅限 NODE_ENV != production）。請儘速設定 JWT_SECRET。');
    warnedFallback = true;
  }
  return DEV_FALLBACK_SECRET;
}

function verifyToken(token) {
  return jwt.verify(token, getSecret());
}

function signToken(payload, opts = {}) {
  return jwt.sign(payload, getSecret(), {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
    ...opts,
  });
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * 員工中央登入：身分只認中央 cookie，用員工編號對到既有 admin_users 列，
 * req.adminUser 的形狀與 JWT payload 相同。撤銷、到期、未開通都不改看 Bearer。
 */
function requireCentralAdmin({ auth, siteOrigin }, req, res, next) {
  const reject = (status, error, code) => res.status(status).json({ error, code, centralLogin: true });
  auth.identify(req, res, async (identifyError) => {
    try {
      if (identifyError) throw identifyError;
      if (!req.staff) return reject(401, '登入已過期，請重新登入', 'LOGIN_REQUIRED');
      if (!SAFE_METHODS.has(req.method) && !isSameSite(req.headers, siteOrigin)) {
        return reject(403, '請求來源不是本站，已拒絕', 'INVALID_ORIGIN');
      }
      // 延遲載入的理由同 checkSession。
      // eslint-disable-next-line global-require
      const user = await require('../services/adminSession').centralUser(req.staff.employeeCode);
      if (!user) return reject(403, '尚未在家教系統開通，請主管開通', 'CENTRAL_NOT_PROVISIONED');
      req.adminUser = user;
      req.adminZoneVenueIds = await selectedZoneVenueIds(req);
    } catch (err) {
      console.error('[adminAuth] 驗證登入狀態失敗：', err.message);
      return reject(503, '暫時無法確認登入狀態，請稍後再試', 'AUTH_CHECK_UNAVAILABLE');
    }
    return next();
  });
}

function requireAdminAuth(req, res, next) {
  const central = req.app?.locals?.daosAuth;
  if (central && hasStaffCookie(req.headers)) return requireCentralAdmin(central, req, res, next);
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Missing bearer token' });
  try {
    const payload = verifyToken(token);
    if (!BACKOFFICE_ROLES.includes(payload.role)) {
      return res.status(403).json({ error: 'Not a backoffice token' });
    }
    // Task #90：venue_ids 為主，venue_id 維持作為「主場館 / 第一筆」的向後相容欄位
    payload.venue_ids = cleanVenueList(payload.venue_ids || (payload.venue_id ? [payload.venue_id] : []));
    payload.venue_id = payload.venue_ids[0] || payload.venue_id || null;
    req.adminUser = payload;
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
  // 角色權限 A 期：簽章對了還不夠，要確認這張憑證現在仍然代表這個人。
  // 停用、改密碼、身分或場館被調整之後，舊憑證立即失效，不用等 7 天自然過期。
  // 規則細節見 services/adminSession.js。
  //
  // 資料庫讀不到時回 503 而不是 401：前端收到 401 會把人登出，
  // 資料庫抖一下就把整間公司踢出去，比讓人稍後重試糟得多。
  return checkSession(req.adminUser).then(async (bad) => {
    if (bad) return bad;
    req.adminZoneVenueIds = await selectedZoneVenueIds(req);
    return null;
  }).then((bad) => {
    if (bad) return res.status(401).json(bad);
    return next();
  }, (err) => {
    console.error('[adminAuth] 驗證登入狀態失敗：', err.message);
    return res.status(503).json({ error: '暫時無法確認登入狀態，請稍後再試', code: 'AUTH_CHECK_UNAVAILABLE' });
  });
}

function checkSession(payload) {
  // 延遲載入：adminSession → routes/admin/auth → 本檔，頂端 require 會循環。
  // eslint-disable-next-line global-require
  return require('../services/adminSession').checkToken(payload);
}

/**
 * Task #90：抓「目前 admin user 可見的場館清單」。
 *   - admin            → null（不過濾，全部場館可見）
 *   - manager / staff  → venue_ids 陣列；若無任何場館 → ['__no_venue__']（fail closed）
 *   - 管理職在左上角選了地區（只在讀取時）→ 縮到那一區的場館，admin 也一樣
 * 呼叫端應用法：
 *   const scope = getScopedVenueIds(req);
 *   if (scope) { args.push(scope); sql += ` AND xxx.venue_id = ANY($n::text[])`; }
 */
function getScopedVenueIds(req) {
  const u = req.adminUser;
  if (!u) return ['__no_venue__'];
  const zone = req.adminZoneVenueIds;
  if (zone) return zone.length ? zone : ['__no_venue__'];
  return getAccountVenueIds(req);
}

/** 帳號本身的場館權限，不受左上角地區切換影響。用在「這個人有沒有權限」而不是「現在看哪一區」的判斷。 */
function getAccountVenueIds(req) {
  const u = req.adminUser;
  if (!u) return ['__no_venue__'];
  if (u.role === 'admin') return null;
  const ids = cleanVenueList(u.venue_ids);
  return ids.length ? ids : ['__no_venue__'];
}

/**
 * Task #90：判斷某筆資料的 venue_id 是否在目前 admin user 的可見範圍內。
 *   - admin → 永遠允許（讀取時選了地區則只限那一區）
 *   - manager / staff → 必須落在 venue_ids 內，否則 false
 *   - venueId 為 null / 空 → 視為「未綁定場館」，僅 admin 可操作
 */
function isVenueInScope(req, venueId) {
  const scope = getScopedVenueIds(req);
  if (scope === null) return true;
  if (!venueId) return false;
  return scope.includes(String(venueId));
}

function requireAdminRole(...roles) {
  return (req, res, next) => {
    if (!req.adminUser) return res.status(401).json({ error: 'Unauthenticated' });
    if (!roles.includes(req.adminUser.role)) {
      return res.status(403).json({ error: `需要角色：${roles.join('/')}` });
    }
    next();
  };
}

/** 啟動時呼叫；production 缺 JWT_SECRET 直接 throw 讓 process 結束。 */
function assertSecretConfigured() {
  if (IS_PROD) {
    // 直接呼叫一次 getSecret()；若有問題會 throw
    getSecret();
  }
}

module.exports = {
  BACKOFFICE_ROLES,
  signToken,
  verifyToken,
  requireAdminAuth,
  requireAdminRole,
  assertSecretConfigured,
  getSecret,
  getScopedVenueIds,
  getAccountVenueIds,
  isVenueInScope,
};
