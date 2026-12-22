'use strict';
/**
 * 舊課程包匯入 API，掛在 /api/integrations/legacy-packages。用法見 docs/legacy-packages-api.md。
 *
 *   GET    /            自己場館的包與轉入狀態
 *   POST   /            匯入一批（預設試跑；dry_run: false 才寫入）
 *   POST   /transfer    把對得上的包轉成訂單（預設試跑）
 *   DELETE /:no         刪除還沒轉入的包
 *
 * 金鑰在 INTEGRATION_KEYS 要有 legacy_import: true，而且只綁一個場館。場館一律由金鑰決定。
 */
const express = require('express');
const { requireIntegrationKey, isVenueEnabled } = require('../middlewares/integrationAuth');
const legacy = require('../services/legacyPackageImport');
const { enabled: transferEnabled } = require('../services/yazhengAutoTransfer');

const router = express.Router();

const handle = (fn) => async (req, res) => {
  try { await fn(req, res); } catch (err) {
    console.error('[integrations/legacy-packages]', err.code || err.name);
    res.status(500).json({ error: '處理失敗，資料沒有寫入完成，請稍後用同一批資料重試', code: 'LEGACY_IMPORT_FAILED' });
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

router.get('/', handle(async (req, res) => {
  res.json({ venue_id: req.venueId, packages: await legacy.listPackages(req.venueId) });
}));

router.post('/', handle(async (req, res) => {
  const packages = req.body?.packages;
  if (!Array.isArray(packages) || !packages.length || packages.length > legacy.MAX_BATCH) {
    return res.status(400).json({ error: `packages 要是 1 到 ${legacy.MAX_BATCH} 筆的陣列`, code: 'BATCH_INVALID' });
  }
  const dryRun = isDryRun(req);
  const result = await legacy.importPackages({ ...context(req), packages, dryRun });
  if (result.problems) {
    return res.status(400).json({ error: '有資料不合格，整批都沒有寫入', code: 'PACKAGES_INVALID', problems: result.problems });
  }
  return res.json({ dry_run: dryRun, ...result });
}));

router.post('/transfer', handle(async (req, res) => {
  const dryRun = isDryRun(req);
  if (!dryRun && !transferEnabled()) {
    return res.status(409).json({ error: '自動轉入目前關閉', code: 'TRANSFER_DISABLED' });
  }
  return res.json({ dry_run: dryRun, ...await legacy.transferPackages({ ...context(req), dryRun }) });
}));

router.delete('/:no', handle(async (req, res) => {
  const outcome = legacy.validNo(req.params.no)
    ? await legacy.deletePackage({ ...context(req), no: req.params.no }) : 'NOT_FOUND';
  if (outcome === 'NOT_FOUND') return res.status(404).json({ error: '找不到這個舊單號', code: outcome });
  if (outcome === 'ALREADY_TRANSFERRED') return res.status(409).json({ error: '已經轉成訂單，不能刪除', code: outcome });
  return res.json({ deleted: Number(req.params.no) });
}));

module.exports = router;
