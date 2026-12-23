'use strict';
/**
 * 員工中央登入（daos-central-auth）的接線。只用在後台；家長、教練、LINE 登入不經過這裡。
 * 四個 DAOS_AUTH_ 必填變數沒設齊時完全不掛，行為與接入前相同。
 */
const {
  createDaosAuth,
  parseCookies,
  STAFF_COOKIE_NAME,
} = require('../vendor/daos-auth-client/daos-auth-client.cjs');

const REQUIRED = ['DAOS_AUTH_ISSUER', 'DAOS_AUTH_CLIENT_SECRET', 'DAOS_AUTH_COOKIE_SECRET', 'DAOS_AUTH_BASE_URL'];

/** 帶著中央 cookie（不論是否仍有效）的請求只看中央身分。 */
function hasStaffCookie(headers) {
  return parseCookies(headers.cookie)[STAFF_COOKIE_NAME] !== undefined;
}

/** 有 Origin 看 Origin，沒有才看 Referer，兩者都沒有就拒絕。 */
function isSameSite(headers, siteOrigin) {
  const source = headers.origin ?? headers.referer;
  try {
    return !!source && new URL(source).origin === siteOrigin;
  } catch {
    return false;
  }
}

async function isCentralAuthUp(issuer) {
  try {
    const reply = await fetch(`${issuer.replace(/\/+$/, '')}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(3000) });
    await reply.body?.cancel();
    return reply.ok;
  } catch {
    return false;
  }
}

/** 元件的登入失敗頁沒有任何按鈕；改回後台登入頁，那裡能重試或用原帳密。 */
const CALLBACK_FAILURE_PAGES = {
  400: '/admin/login',
  403: '/admin/login?central=denied',
  503: '/admin/login?central=down',
};
function returnToLoginOnFailure(_req, res, next) {
  const send = res.send;
  res.send = function (body) {
    res.send = send;
    const page = CALLBACK_FAILURE_PAGES[res.statusCode];
    if (!page) return res.send(body);
    res.redirect(303, page);
    return res;
  };
  next();
}

function installDaosAuth(app, env = process.env, overrides = {}) {
  const missing = REQUIRED.filter((key) => !env[key]);
  if (missing.length === REQUIRED.length) return undefined;
  if (missing.length) {
    console.error(`[daosAuth] 中央登入停用，缺少環境變數：${missing.join(', ')}`);
    return undefined;
  }
  let auth;
  let siteOrigin;
  try {
    siteOrigin = new URL(env.DAOS_AUTH_BASE_URL).origin;
    auth = createDaosAuth({
      issuer: env.DAOS_AUTH_ISSUER,
      clientId: env.DAOS_AUTH_CLIENT_ID || 'tutoring',
      clientSecret: env.DAOS_AUTH_CLIENT_SECRET,
      cookieSecret: env.DAOS_AUTH_COOKIE_SECRET,
      baseUrl: env.DAOS_AUTH_BASE_URL,
      directReturn: false,
      ...overrides,
    });
  } catch (err) {
    console.error('[daosAuth] 中央登入建立失敗，已停用：', err?.name || 'Error');
    return undefined;
  }
  app.get('/__auth/login', (_req, res, next) => {
    isCentralAuthUp(env.DAOS_AUTH_ISSUER)
      .then((up) => (up ? next() : res.redirect(303, '/admin/login?central=down')), next);
  });
  app.get('/__auth/callback', returnToLoginOnFailure);
  app.use(auth.router);
  app.locals.daosAuth = { auth, siteOrigin };
  return auth;
}

module.exports = { installDaosAuth, hasStaffCookie, isSameSite };
