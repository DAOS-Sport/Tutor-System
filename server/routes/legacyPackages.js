'use strict';
/**
 * 舊課程包匯入 API，掛在 /api/integrations/legacy-packages。用法見 docs/legacy-packages-api.md。
 *
 *   GET    /            自己場館的包與轉入狀態
 *   POST   /            匯入一批（預設試跑；dry_run: false 才寫入）
 *   POST   /transfer    把對得上的包轉成訂單（預設試跑）
 *   DELETE /:no         刪除還沒轉入的包
 *   POST   /mcp         同樣四個動作的 MCP 版，給 agent 用
 *
 * 金鑰在 INTEGRATION_KEYS 要有 legacy_import: true，而且只綁一個場館。場館一律由金鑰決定。
 */
const express = require('express');
const { requireIntegrationKey, isVenueEnabled } = require('../middlewares/integrationAuth');
const legacy = require('../services/legacyPackageImport');
const { handleMcp } = require('../mcp/legacyPackages');

const router = express.Router();

const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    console.error('[integrations/legacy-packages]', err.code || err.name);
    if (!res.headersSent) res.status(500).json({ error: '處理失敗，資料沒有寫入完成，請稍後用同一批資料重試', code: 'LEGACY_IMPORT_FAILED' });
  }
};

router.use(requireIntegrationKey, async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const { venueIds, legacyImport } = req.integration;
  if (!legacyImport || venueIds?.length !== 1 || !legacy.canImport(venueIds[0])) {
    return res.status(403).json({ error: '這把金鑰不能匯入舊課程包', code: 'LEGACY_IMPORT_FORBIDDEN' });
  }
  [req.venueId] = venueIds;
  if (!await isVenueEnabled(req.venueId)) {
    return res.status(403).json({ error: '這個場館的整合功能目前停用', code: 'VENUE_DISABLED' });
  }
  return next();
});

const isDryRun = (req) => req.body?.dry_run !== false;
const context = (req) => ({ venueId: req.venueId, label: req.integration.label });
const STATUS = { BATCH_INVALID: 400, PACKAGES_INVALID: 400, NOT_FOUND: 404, ALREADY_TRANSFERRED: 409, TRANSFER_DISABLED: 409 };
const send = (res, result) => res.status(STATUS[result.code] || 200).json(result);

// 只用 POST；GET／DELETE 要回 405，MCP 用戶端才知道這裡沒有串流與連線狀態。
router.post('/mcp', handle((req, res) => handleMcp(req, res, context(req))));
router.all('/mcp', (req, res) => res.set('Allow', 'POST').status(405).json({ error: 'MCP 只接受 POST', code: 'METHOD_NOT_ALLOWED' }));

router.get('/', handle(async (req, res) => {
  res.json({ venue_id: req.venueId, packages: await legacy.listPackages(req.venueId) });
}));

router.post('/', handle(async (req, res) => {
  send(res, await legacy.importBatch({ ...context(req), packages: req.body?.packages, dryRun: isDryRun(req) }));
}));

router.post('/transfer', handle(async (req, res) => {
  send(res, await legacy.transferBatch({ ...context(req), dryRun: isDryRun(req) }));
}));

router.delete('/:no', handle(async (req, res) => {
  send(res, await legacy.removePackage({ ...context(req), no: req.params.no }));
}));

module.exports = router;
