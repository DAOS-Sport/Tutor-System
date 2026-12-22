'use strict';
/**
 * 舊課程包匯入的 MCP 工具，掛在 /api/integrations/legacy-packages/mcp，認證與場館範圍由該路由負責。
 * 和 /mcp（工作區遠端操控，能改程式）是兩回事：這裡只有舊課程包，可以發給外部 agent。
 *
 * 無狀態：每個請求建一個 server，多個執行個體之間不用共用連線。
 */
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { z } = require('zod');
const legacy = require('../services/legacyPackageImport');

const INSTRUCTIONS = `把一個場館的舊系統課程包送進家教系統，並把對得上的包轉成訂單。場館由金鑰決定。

操作順序：
1. import_legacy_packages 試跑，修到沒有 problems。
2. 請主管核對筆數與總剩餘堂數。
3. import_legacy_packages 加 dry_run: false 正式寫入。
4. transfer_legacy_packages 試跑，把會轉的和在等的列給主管。
5. 主管確認後，transfer_legacy_packages 加 dry_run: false。

一定要遵守：
- 正式寫入後，每天 01:15（台灣時間）系統會自動把符合條件的包轉成訂單，不會再問。主管還沒核對，不要正式寫入。
- 轉成訂單後，這裡不能改也不能刪。
- 等待中的包會用最後一次匯入的堂數轉。匯入後舊系統要停止扣課。又有上課時，下一個 01:15 前重新匯入新數字；有退費、過期或爭議時，刪除那一包，交櫃台處理。
- 有過期、已退費或有爭議堂數的包不要匯入，也不要改 total_sessions 或 remaining_sessions 去湊數字。列給主管，交櫃台處理。
- 資料缺漏時不要自己補，列給主管。
- 交給櫃台時，給 counter_no（10 位），不要給 no。`;

const dryRun = z.boolean().optional().describe('預設 true（試跑，不留資料）。只有主管確認後才給 false');
const no = z.number().int().min(1).max(999999999).describe('舊單號，1 到 9 位數字。同一包永遠用同一個號碼');

const packageShape = z.object({
  no,
  phone: z.string().describe('家長手機，09 開頭 10 碼'),
  student_names: z.array(z.string()).describe('學員全名，人數要等於 course_type'),
  coach: z.string().describe('教練全名，和新系統一致'),
  course_name: z.string().optional().describe('舊系統課程名稱。含 (20%) 或 (50%) 時，購入係數分別記 1.2、1.5'),
  course_type: z.number().int().describe('1 對幾，例如 1 對 2 填 2'),
  total_sessions: z.number().int().describe('舊系統的原始總堂數，要等於 uses 筆數加 remaining_sessions；不相等就不要匯入，列給主管'),
  remaining_sessions: z.number().int().describe('剩餘堂數，至少 1。有過期、已退費或有爭議堂數的包不要匯入，列給主管'),
  purchase_date: z.string().describe('購買日，YYYY-MM-DD'),
  uses: z.array(z.object({
    at: z.string().describe('上課時間，要帶時區，例如 2026-08-05T19:00:00+08:00'),
    coach: z.string().optional().describe('這一堂實際上課的教練全名；省略會記成這包的教練'),
  })).describe('已上過的每一堂；沒上過給空陣列'),
  member_code: z.string().optional().describe('舊系統的學員編號'),
});

const reply = (value, isError = false) => ({ isError, content: [{ type: 'text', text: JSON.stringify(value) }] });

const run = (fn) => async (args) => {
  try {
    const value = await fn(args);
    return reply(value, Boolean(value.code));
  } catch (err) {
    console.error('[mcp/legacy-packages]', err.code || err.name);
    return reply({ error: '處理失敗，請先查詢目前狀態，再用同一批資料重試', code: 'LEGACY_IMPORT_FAILED' }, true);
  }
};

function createServer(context) {
  const server = new McpServer({ name: 'daos-legacy-packages', version: '1.0.0' }, { instructions: INSTRUCTIONS });

  server.registerTool('list_legacy_packages', {
    description: '列出這個場館的舊課程包。state 是 waiting（等待轉入）、transferred（已轉成訂單）或 cancelled（轉成的訂單已取消或退費，不會再自動轉，交給櫃台）。',
    annotations: { readOnlyHint: true },
  }, run(async () => ({ venue_id: context.venueId, packages: await legacy.listPackages(context.venueId) })));

  server.registerTool('import_legacy_packages', {
    description: '匯入一批舊課程包，預設試跑。任何一筆不合格就整批不寫，problems 的 index 從 0 起算。'
      + '重送不會重複，內容有變就更新。有過期、已退費或有爭議堂數的包不要匯入。正式寫入後，下一個 01:15（台灣時間）起會自動轉成訂單。',
    inputSchema: { dry_run: dryRun, packages: z.array(packageShape).min(1).max(legacy.MAX_BATCH) },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
  }, run(({ packages, dry_run }) => legacy.importBatch({ ...context, packages, dryRun: dry_run !== false })));

  server.registerTool('transfer_legacy_packages', {
    description: '把對得上的包轉成訂單，預設試跑，一次最多 50 包。轉了不能用這裡的工具復原。'
      + '轉成的訂單金額是 0，到期日固定 2027-10-23，不會通知家長。'
      + '試跑每次都看到同一批；正式轉完一批後，再試跑下一批給主管看。',
    inputSchema: { dry_run: dryRun },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, run(({ dry_run }) => legacy.transferBatch({ ...context, dryRun: dry_run !== false })));

  server.registerTool('delete_legacy_package', {
    description: '刪除一個還沒轉入的包。沒有試跑，呼叫就刪，先取得主管確認。',
    inputSchema: { no },
    annotations: { readOnlyHint: false, destructiveHint: true },
  }, run((args) => legacy.removePackage({ ...context, no: args.no })));

  return server;
}

async function handleMcp(req, res, context) {
  // 流量上限是一個請求算一次；陣列裡的動作也會同時跑，不照順序。
  if (Array.isArray(req.body)) {
    return res.status(400).json({ jsonrpc: '2.0', id: null, error: { code: -32600, message: '一次只能送一個請求' } });
  }
  const server = createServer(context);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  return transport.handleRequest(req, res, req.body);
}

module.exports = { handleMcp };
