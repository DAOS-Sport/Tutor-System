'use strict';
// 後台場館範圍：Z03 整理表、用手機查家長／加家庭成員、教練名單，只回自己場館的資料；admin 不受限。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_SCOPE_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

async function inner() {
  const { once } = require('node:events');
  const express = require('../server/node_modules/express');
  await require('../server/bootstrap/admin').bootstrap();
  await require('../server/bootstrap/coreSchema').bootstrap();
  await require('../server/bootstrap/familySchema').bootstrap();
  await require('../server/models/db').pool.query(require('../server/services/teachingItems').SCHEMA_SQL);
  const { pool } = require('../server/models/db');

  // 不出網路：寫回 Ragic 的動作只記錄。
  const ragicWrites = [];
  require('../server/services/ragic').upsertParentStrict = async (payload, id) => { ragicWrites.push(id); return {}; };
  const adminSessionPath = require.resolve('../server/services/adminSession');
  require.cache[adminSessionPath] = {
    id: adminSessionPath, filename: adminSessionPath, loaded: true,
    exports: { checkToken: async () => null, invalidate: () => {}, snapshot: async () => null },
  };
  const permissionsPath = require.resolve('../server/services/rolePermissions');
  require.cache[permissionsPath] = {
    id: permissionsPath, filename: permissionsPath, loaded: true,
    exports: { ...require('../server/services/rolePermissions'), canUserAccess: async () => true, canUserDo: async () => true },
  };
  const { ensureUnassignedCoach } = require('../server/services/unassignedCoach');
  const { signToken } = require('../server/middlewares/adminAuth');
  await ensureUnassignedCoach();

  await pool.query(`INSERT INTO venues (id, name, is_active) VALUES
    ('ZV1', '虛構東館 (test)', TRUE), ('ZV2', '虛構西館', TRUE)`);

  const token = (role, venues) => signToken({ sub: `scope-${role}`, username: `scope-${role}`, name: '虛構人員', role, venue_ids: venues });
  const east = token('staff', ['ZV1']);
  const west = token('staff', ['ZV2']);
  const none = token('staff', []);
  const admin = token('admin', []);

  const app = express();
  app.use(express.json());
  app.use('/z03', require('../server/routes/admin/ragicZ03'));
  app.use('/families', require('../server/routes/admin/families'));
  app.use('/customer-parents', require('../server/routes/admin/customerParents'));
  app.use('/staff', require('../server/routes/admin/staff'));
  app.use('/venues', require('../server/routes/venues'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (tk, method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  let passed = 0;
  const step = async (label, fn) => { await fn(); passed += 1; console.log('  ok   ' + label); };

  try {
    const z03 = {};
    for (const [key, venue] of [['east', '虛構東館'], ['west', '虛構西館'], ['westId', 'ZV2'], ['unknown', '待補登'], ['blank', null]]) {
      z03[key] = (await pool.query(
        `INSERT INTO ragic_z03_records (z01_ragic_record_id, raw_name, venue_raw, phone, status)
         VALUES ($1, $2, $3, '0900000301', 'pending') RETURNING id`, [`scope-${key}`, `虛構${key}`, venue])).rows[0].id;
    }
    const rowOf = async (id) => (await pool.query('SELECT * FROM ragic_z03_records WHERE id = $1', [id])).rows[0];
    const idsOf = (r) => r.data.items.map((x) => String(x.id)).sort();
    const want = (...keys) => keys.map((k) => String(z03[k])).sort();

    await step('Z03 清單與統計只算自己場館；認不出場館的只有 admin 看得到', async () => {
      assert.deepEqual(idsOf(await call(east, 'GET', '/z03?status=all')), want('east'));
      assert.deepEqual(idsOf(await call(west, 'GET', '/z03?status=all')), want('west', 'westId'));
      assert.deepEqual(idsOf(await call(west, 'GET', '/z03?status=all&q=0900000301&limit=50')), want('west', 'westId'));
      assert.deepEqual(idsOf(await call(none, 'GET', '/z03?status=all')), []);
      assert.deepEqual(idsOf(await call(admin, 'GET', '/z03?status=all')), want('east', 'west', 'westId', 'unknown', 'blank'));
      assert.equal((await call(east, 'GET', '/z03/stats')).data.total, 1);
      assert.equal((await call(west, 'GET', '/z03/stats')).data.pending, 2);
      assert.equal((await call(none, 'GET', '/z03/stats')).data.total, 0);
      assert.equal((await call(admin, 'GET', '/z03/stats')).data.total, 5);
    });

    await step('Z03 別館的單筆：改、修姓名、標誤判、刪除都回 404 而且沒動到資料', async () => {
      for (const key of ['west', 'unknown', 'blank']) {
        const before = await rowOf(z03[key]);
        const id = z03[key];
        const replies = [
          await call(east, 'PATCH', `/z03/${id}/draft`, { record: { raw_name: '竄改' } }),
          await call(east, 'PATCH', `/z03/${id}`, { fixed_name: '竄改' }),
          await call(east, 'POST', `/z03/${id}/dismiss`),
          await call(east, 'DELETE', `/z03/${id}?confirm=true`),
        ];
        assert.deepEqual(replies.map((r) => r.status), [404, 404, 404, 404], key);
        assert.deepEqual(await rowOf(id), before, key);
      }
      assert.equal((await call(east, 'PATCH', '/z03/not-a-number', { fixed_name: '竄改' })).status, 404);
      assert.deepEqual(ragicWrites, [], '沒有寫回 Ragic');
    });

    await step('Z03 自己場館的可以改，但不能把館別改到別館', async () => {
      const moved = await call(east, 'PATCH', `/z03/${z03.east}/draft`, { record: { raw_name: '虛構新名', venue_raw: '虛構西館' } });
      assert.equal(moved.status, 403, JSON.stringify(moved.data));
      assert.equal((await rowOf(z03.east)).raw_name, '虛構east');
      const ok = await call(east, 'PATCH', `/z03/${z03.east}/draft`, { record: { raw_name: '虛構新名', venue_raw: '虛構東館' } });
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      assert.equal((await rowOf(z03.east)).raw_name, '虛構新名');
      const byAdmin = await call(admin, 'PATCH', `/z03/${z03.unknown}/draft`, { record: { venue_raw: '虛構西館' } });
      assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
    });

    await step('Z03 歸檔預覽與套用也照場館', async () => {
      const awaiting = '/z03/review-archive/preview?policy=REVIEWED_AWAITING_PARENT_LOGIN';
      assert.equal((await call(east, 'GET', awaiting)).data.reviewed, 1);
      assert.equal((await call(admin, 'GET', awaiting)).data.reviewed, 5);
      const r = await call(east, 'POST', '/z03/review-archive', {
        policy: 'REVIEWED_AWAITING_PARENT_LOGIN', items: [{ id: String(z03.west), version: 'a'.repeat(64) }],
      });
      assert.equal(r.status, 404, JSON.stringify(r.data));
    });

    const uid = (n) => 'U' + String(n).padStart(32, '0');
    const parent = async (name, phone, venue, lineUid) => (await pool.query(
      `INSERT INTO parents (name, phone, primary_venue_id, line_uid, is_active) VALUES ($1, $2, $3, $4, TRUE) RETURNING id`,
      [name, phone, venue, lineUid])).rows[0].id;
    const eastParent = await parent('虛構東家長', '0900000401', 'ZV1', uid(1));
    const eastSpouse = await parent('虛構東配偶', '0900000402', 'ZV1', uid(2));
    await parent('虛構西家長', '0900000403', 'ZV2', uid(3));

    await step('家長清單用身份篩選，只回符合的人', async () => {
      await pool.query("UPDATE parents SET identity = '虛構身份' WHERE id = $1", [eastParent]);
      const r = await call(east, 'GET', `/customer-parents?identity=${encodeURIComponent('虛構身份')}`);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual(r.data.map((p) => p.name), ['虛構東家長']);
      const others = (await call(east, 'GET', '/customer-parents')).data.filter((p) => p.name !== '虛構東家長');
      assert.ok(others.length >= 1);
      for (const saved of ['一般身分', '一般身份', '', null]) {
        await pool.query('UPDATE parents SET identity = $1 WHERE id = ANY($2::uuid[])', [saved, others.map((p) => p.id)]);
        const general = await call(east, 'GET', `/customer-parents?identity=${encodeURIComponent('一般身份')}`);
        assert.equal(general.data.length, others.length, `資料存成「${saved}」時，選一般身份也要列出來`);
      }
    });
    await parent('虛構西未綁', '0900000404', 'ZV2', null);
    await parent('虛構無館別', '0900000405', null, uid(5));

    await step('手機查家長：別館與查無此人的回應完全相同，不露出姓名或綁定狀態', async () => {
      const missing = await call(east, 'GET', '/families/lookup?phone=0900000499');
      assert.equal(missing.status, 404);
      for (const phone of ['0900000403', '0900000404', '0900000405']) {
        assert.deepEqual(await call(east, 'GET', `/families/lookup?phone=${phone}`), missing, phone);
      }
      assert.equal((await call(east, 'GET', '/families/lookup?phone=0900000402')).data.parent_id, eastSpouse);
      assert.equal((await call(west, 'GET', '/families/lookup?phone=0900000403')).data.name, '虛構西家長');
      assert.equal((await call(admin, 'GET', '/families/lookup?phone=0900000405')).data.name, '虛構無館別');
    });

    await step('加家庭成員：別館家長加不進來，也不留下空家庭；同館照常', async () => {
      const denied = await call(east, 'POST', `/families/by-parent/${eastParent}/members`, { phone: '0900000403' });
      assert.equal(denied.status, 404, JSON.stringify(denied.data));
      assert.equal((await pool.query('SELECT 1 FROM family_members')).rowCount, 0);
      const ok = await call(east, 'POST', `/families/by-parent/${eastParent}/members`, { phone: '0900000402' });
      assert.equal(ok.status, 200, JSON.stringify(ok.data));
      const again = await call(east, 'POST', `/families/${ok.data.result.family_id}/members`, { phone: '0900000403' });
      assert.equal(again.status, 404, JSON.stringify(again.data));
      const byAdmin = await call(admin, 'POST', `/families/${ok.data.result.family_id}/members`, { phone: '0900000403' });
      assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
    });

    for (const [id, name, venues] of [['S9301', '虛構東教練', ['ZV1']], ['S9302', '虛構西教練', ['ZV2']], ['S9303', '虛構跨館教練', ['ZV1', 'ZV2']]]) {
      await pool.query(`INSERT INTO admin_staff (id, name, role, is_coach, active) VALUES ($1, $2, 'coach', TRUE, TRUE)`, [id, name]);
      const c = (await pool.query(
        `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier)
         VALUES ($1, $2, $3, TRUE, 1) RETURNING id`, [id, name, '091100' + id.slice(1)])).rows[0].id;
      for (const v of venues) await pool.query('INSERT INTO coach_venues (coach_id, venue_id) VALUES ($1, $2)', [c, v]);
    }

    await step('教練名單只列自己場館，「待分配」照舊；指定別館回空清單', async () => {
      const names = async (tk, query = '') => {
        const r = await call(tk, 'GET', '/staff/coaches' + query);
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return r.data.filter((c) => !c.is_placeholder).map((c) => c.name).sort();
      };
      const all = ['虛構東教練', '虛構西教練', '虛構跨館教練'].sort();
      assert.deepEqual((await names(admin)).filter((n) => n.startsWith('虛構')), all, 'admin 不限場館（另有內建示範教練）');
      assert.deepEqual(await names(east), ['虛構東教練', '虛構跨館教練'].sort());
      assert.deepEqual(await names(east, '?venueId=ZV1'), ['虛構東教練', '虛構跨館教練'].sort());
      assert.deepEqual(await names(east, '?venueId=ZV2'), [], '跨館教練也不能靠指定別館查出來');
      assert.deepEqual(await names(none), []);
      const list = (await call(east, 'GET', '/staff/coaches')).data;
      assert.ok(list.some((c) => c.is_placeholder), '待分配教練要留著');
    });

    await step('公開場館清單帶定價區，家長端用它分區', async () => {
      const row = (await call(admin, 'GET', '/venues')).data.find((v) => v.id === 'ZV1');
      assert.ok('pricing_zone_id' in row);
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_routes_db_test: ${passed} passed`);
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_scope_' + process.pid;
  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    url.pathname = '/' + name;
    const run = spawnSync(process.execPath, [__filename], {
      cwd: ROOT, encoding: 'utf8', timeout: 180000,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', DATABASE_URL: url.toString(),
        JWT_SECRET: 'venue-scope-db-test-secret', VENUE_SCOPE_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_SCOPE_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
