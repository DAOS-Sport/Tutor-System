'use strict';
// 後台家庭功能的場館範圍：家庭建議、預先登記、由別館管理的家庭。admin 不受限。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_SCOPE_FAMILIES_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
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

  // 不出網路：LINE 通知不送。
  require('../server/services/familyNotify').sendNotices = async () => {};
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
  const { signToken } = require('../server/middlewares/adminAuth');
  // familySchema 沒建這三個成員開關欄位（正式環境的庫另外有），測試庫自己補。
  for (const column of ['member_enabled', 'line_access_enabled', 'push_enabled']) {
    await pool.query(`ALTER TABLE family_members ADD COLUMN IF NOT EXISTS ${column} BOOLEAN NOT NULL DEFAULT TRUE`);
  }

  const zone = async (name) => (await pool.query(
    'INSERT INTO pricing_zones (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  // ZV3 跟 ZV1 同一個定價區：同區各館視為同一邊。
  await pool.query(`INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES
    ('ZV1', '虛構東館 (test)', TRUE, $1), ('ZV2', '虛構西館', TRUE, $2), ('ZV3', '虛構東二館', TRUE, $1),
    ('ZV8', '虛構舊館', FALSE, NULL)`, [await zone('虛構東區'), await zone('虛構西區')]);

  const token = (role, venues) => signToken({ sub: `fam-${role}`, username: `fam-${role}`, name: '虛構人員', role, venue_ids: venues });
  const east = token('staff', ['ZV1']);
  const west = token('staff', ['ZV2']);
  const none = token('staff', []);
  const admin = token('admin', []);

  const app = express();
  app.use(express.json());
  app.use('/families', require('../server/routes/admin/families'));
  app.use('/customer-parents', require('../server/routes/admin/customerParents'));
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
  let failed = 0;
  const step = async (label, fn) => {
    try { await fn(); passed += 1; console.log('  ok   ' + label); }
    catch (err) { failed += 1; console.log('  FAIL ' + label + '\n       ' + String(err.message).split('\n').slice(0, 6).join('\n       ')); }
  };

  try {
    let seq = 500;
    const parent = async (name, venue) => {
      seq += 1;
      const phone = '0900000' + seq;
      const id = (await pool.query(
        `INSERT INTO parents (name, phone, primary_venue_id, line_uid, is_active) VALUES ($1, $2, $3, $4, TRUE) RETURNING id`,
        [name, phone, venue, 'U' + String(seq).padStart(32, '0')])).rows[0].id;
      return { id, phone };
    };
    const student = async (p, idNumber) => (await pool.query(
      `INSERT INTO students (parent_id, name, id_number, birth_date, is_active) VALUES ($1, '虛構學員', $2, '2016-01-01', TRUE) RETURNING id`,
      [p.id, idNumber])).rows[0].id;

    const [eastA, eastB, eastOwner, eastSpare] = [
      await parent('虛構東甲', 'ZV1'), await parent('虛構東乙', 'ZV1'), await parent('虛構東戶長', 'ZV1'), await parent('虛構東備用', 'ZV1')];
    const [westA, westB, westOwner, westPlain] = [
      await parent('虛構西甲', 'ZV2'), await parent('虛構西乙', 'ZV2'), await parent('虛構西戶長', 'ZV2'), await parent('虛構西單人', 'ZV2')];
    const eastInWest = await parent('虛構東成員', 'ZV1');
    const westInEast = await parent('虛構西成員', 'ZV2');

    // 三組建議：東東、東西、西西
    const pairIds = [];
    for (const [a, b, idNumber] of [[eastA, eastB, 'A100000001'], [eastA, westA, 'A100000002'], [westA, westB, 'A100000003']]) {
      pairIds.push([await student(a, idNumber), await student(b, idNumber)].sort().join('|'));
    }
    const [ee, ew, ww] = pairIds;

    const family = async (owner, member) => {
      const r = await call(admin, 'POST', `/families/by-parent/${owner.id}/members`, { phone: member.phone });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.result.family_id;
    };
    const westFamily = await family(westOwner, eastInWest);
    const eastFamily = await family(eastOwner, westInEast);

    await step('家庭建議：只列兩邊家長都在自己場館的；admin 全部', async () => {
      const seen = async (tk) => {
        const r = await call(tk, 'GET', '/families/suggestions');
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return r.data.items.map((x) => [x.a.student_id, x.b.student_id].sort().join('|')).sort();
      };
      assert.deepEqual(await seen(east), [ee]);
      assert.deepEqual(await seen(west), [ww]);
      assert.deepEqual(await seen(none), []);
      assert.deepEqual(await seen(admin), [ee, ew, ww].sort());
    });

    const addPending = (tk, familyId, phone, relationship = 'guardian') =>
      call(tk, 'POST', `/families/${familyId}/pending-members`, { phone, relationship });
    const pendingOf = async (phone) => (await pool.query(
      'SELECT * FROM family_pending_members WHERE phone_canonical = $1 AND claimed_parent_id IS NULL', [phone])).rows;

    await step('預先登記：別館已註冊的手機與未註冊手機回應形狀相同；同館照舊 PARENT_EXISTS', async () => {
      for (const [tk, familyId, other, same] of [[east, eastFamily, westPlain, eastSpare], [west, westFamily, eastSpare, westPlain]]) {
        const unknownPhone = tk === east ? '0900000601' : '0900000602';
        const fresh = await addPending(tk, familyId, unknownPhone);
        const registered = await addPending(tk, familyId, other.phone);
        assert.equal(fresh.status, 200, JSON.stringify(fresh.data));
        assert.equal(registered.status, 200, JSON.stringify(registered.data));
        assert.deepEqual(Object.keys(registered.data.result).sort(), Object.keys(fresh.data.result).sort());
        assert.equal((await pendingOf(other.phone))[0].family_id, familyId);
        const exists = await addPending(tk, familyId, same.phone);
        assert.equal(exists.status, 409);
        assert.equal(exists.data.code, 'PARENT_EXISTS');
      }
      await pool.query('DELETE FROM family_pending_members');
      assert.equal((await addPending(admin, eastFamily, westPlain.phone)).data.code, 'PARENT_EXISTS');
      assert.equal((await addPending(admin, eastFamily, eastSpare.phone)).data.code, 'PARENT_EXISTS');
    });

    await step('預先登記：別館家庭已登記的手機不可改掛；自己家庭可更新；admin 可改掛', async () => {
      assert.equal((await addPending(west, westFamily, '0900000611')).status, 200);
      const before = await pendingOf('0900000611');
      const logs = async () => (await pool.query(`SELECT 1 FROM family_audit_logs WHERE action = 'pending_member_added'`)).rowCount;
      const logsBefore = await logs();
      const denied = await addPending(east, eastFamily, '0900000611', 'father');
      assert.equal(denied.status, 409, JSON.stringify(denied.data));
      assert.equal(denied.data.error, '這支手機目前不能預先登記，請聯絡管理員');
      assert.deepEqual(await pendingOf('0900000611'), before);
      assert.equal(await logs(), logsBefore);
      assert.equal((await addPending(none, eastFamily, '0900000611')).status, 404);
      assert.equal((await addPending(east, westFamily, '0900000612')).status, 404);
      assert.equal((await addPending(west, westFamily, '0900000611', 'mother')).status, 200);
      assert.equal((await pendingOf('0900000611'))[0].relationship, 'mother');
      assert.equal((await addPending(admin, eastFamily, '0900000611')).status, 200);
      assert.equal((await pendingOf('0900000611'))[0].family_id, eastFamily);
    });

    await step('預先登記：同區別館已註冊的手機回 PARENT_EXISTS；同區別館家庭登記過的手機可改掛', async () => {
      const east3 = token('staff', ['ZV1', 'ZV3']);
      const [owner3, member3, spare3] = [
        await parent('虛構東二戶長', 'ZV3'), await parent('虛構東二成員', 'ZV3'), await parent('虛構東二備用', 'ZV3')];
      const family3 = await family(owner3, member3);
      const exists = await addPending(east, eastFamily, spare3.phone);
      assert.equal(exists.status, 409, JSON.stringify(exists.data));
      assert.equal(exists.data.code, 'PARENT_EXISTS');
      assert.equal((await addPending(east3, family3, '0900000631')).status, 200);
      const moved = await addPending(east, eastFamily, '0900000631');
      assert.equal(moved.status, 200, JSON.stringify(moved.data));
      assert.equal((await pendingOf('0900000631'))[0].family_id, eastFamily);
    });

    await step('預先登記：另一筆交易同時登記別館家庭，後到的仍回 409', async () => {
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query(
          `INSERT INTO family_pending_members (family_id, phone_canonical, relationship, created_by)
           VALUES ($1, '0900000621', 'guardian', 'test')`, [westFamily]);
        const reply = addPending(east, eastFamily, '0900000621');
        await new Promise((r) => setTimeout(r, 300));
        await other.query('COMMIT');
        assert.equal((await reply).status, 409);
      } finally {
        other.release();
      }
      assert.equal((await pendingOf('0900000621'))[0].family_id, westFamily);
    });

    const counts = async () => (await pool.query(
      `SELECT (SELECT COUNT(*) FROM family_members)::int AS members, (SELECT COUNT(*) FROM family_invites)::int AS invites,
              (SELECT COUNT(*) FROM families)::int AS families`)).rows[0];
    const managed = { family: null, pending_family_id: null, invites: [], managed_elsewhere: true };

    for (const [label, tk, person, spare] of [['東館看西館管理的家庭', east, eastInWest, eastSpare], ['西館看東館管理的家庭', west, westInEast, westPlain]]) {
      await step(`${label}：讀不到內容，也不能加成員或邀請`, async () => {
        assert.equal((await call(admin, 'POST', `/families/by-parent/${person.id}/invites`, {})).status, 200);
        const got = await call(tk, 'GET', `/families/by-parent/${person.id}`);
        assert.equal(got.status, 200, JSON.stringify(got.data));
        assert.deepEqual(got.data, managed);
        const before = await counts();
        for (const [url, body] of [[`/families/by-parent/${person.id}/members`, { phone: spare.phone }], [`/families/by-parent/${person.id}/invites`, {}]]) {
          const r = await call(tk, 'POST', url, body);
          assert.equal(r.status, 409, JSON.stringify(r.data));
          assert.deepEqual(r.data, { error: '這位家長的家庭由其他場館管理，請聯絡管理員', code: 'FAMILY_OTHER_VENUE' });
        }
        assert.deepEqual(await counts(), before);
      });
    }

    await step('擁有者在自己場館的家庭（含別館成員）照常；沒有場館查不到；admin 看得到全部', async () => {
      for (const [tk, owner, familyId] of [[east, eastOwner, eastFamily], [west, westOwner, westFamily]]) {
        const r = await call(tk, 'GET', `/families/by-parent/${owner.id}`);
        assert.equal(r.data.family.id, familyId);
        assert.equal(r.data.family.members.length, 2);
        assert.equal(r.data.managed_elsewhere, undefined);
        assert.equal((await call(tk, 'POST', `/families/by-parent/${owner.id}/invites`, {})).status, 200);
      }
      assert.equal((await call(east, 'POST', `/families/by-parent/${eastOwner.id}/members`, { phone: eastSpare.phone })).status, 200);
      const before = await counts();
      for (const person of [eastInWest, westInEast]) {
        assert.equal((await call(none, 'GET', `/families/by-parent/${person.id}`)).status, 404);
        assert.equal((await call(none, 'POST', `/families/by-parent/${person.id}/members`, { phone: westPlain.phone })).status, 404);
        assert.equal((await call(none, 'POST', `/families/by-parent/${person.id}/invites`, {})).status, 404);
        assert.equal((await call(admin, 'GET', `/families/by-parent/${person.id}`)).data.family.members.some((m) => m.parent_id === person.id), true);
      }
      assert.deepEqual(await counts(), before);
    });

    await step('擁有者在同區別館、沒填館別、館別停用：不算別館管理，讀取、邀請、清單都照常', async () => {
      const east3 = token('staff', ['ZV3']);
      for (const [label, ownerVenue] of [['同區別館', 'ZV1'], ['沒填館別', null], ['館別停用', 'ZV8']]) {
        const owner = await parent(`虛構${label}戶長`, ownerVenue);
        const member = await parent(`虛構${label}成員`, 'ZV3');
        const familyId = await family(owner, member);
        const got = await call(east3, 'GET', `/families/by-parent/${member.id}`);
        assert.equal(got.data.family?.id, familyId, label);
        assert.equal((await call(east3, 'POST', `/families/by-parent/${member.id}/invites`, {})).status, 200, label);
        const list = await call(east3, 'GET', '/customer-parents');
        assert.equal(list.data.find((p) => p.id === member.id).family.role, 'member', label);
      }
    });

    // ── 結果落在別館管理的家庭、預先登記認領、清單摘要 ──
    const familyAdmin = require('../server/services/familyAdmin');
    const tx = async (fn) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        c.release();
      }
    };
    const snapshot = async () => (await pool.query(
      `SELECT (SELECT COUNT(*) FROM family_members)::int AS members, (SELECT COUNT(*) FROM families)::int AS families,
              (SELECT COUNT(*) FROM students WHERE is_active)::int AS active_students,
              (SELECT COUNT(*) FROM family_audit_logs)::int AS logs,
              (SELECT COUNT(*) FROM family_join_requests WHERE status = 'pending')::int AS pending_requests`)).rows[0];
    const otherVenue = { error: '這位家長的家庭由其他場館管理，請聯絡管理員', code: 'FAMILY_OTHER_VENUE' };
    let idSeq = 100;
    const nextId = () => 'TEST-' + (++idSeq); // 非台灣身分證格式，不驗檢查碼

    for (const [label, tk, person, venue] of [['東館', east, eastInWest, 'ZV1'], ['西館', west, westInEast, 'ZV2']]) {
      await step(`${label}：核准申請的結果落在別館管理的家庭 → 409 且整筆回滾；admin 照常`, async () => {
        const kid = await student(person, nextId());
        const applicant = await parent(`虛構${label}申請人`, venue);
        const requestId = (await pool.query(
          `INSERT INTO family_join_requests (applicant_parent_id, target_student_id, relationship)
           VALUES ($1, $2, 'guardian') RETURNING id`, [applicant.id, kid])).rows[0].id;
        const before = await snapshot();
        const denied = await call(tk, 'POST', `/families/requests/${requestId}/approve`);
        assert.equal(denied.status, 409, JSON.stringify(denied.data));
        assert.deepEqual(denied.data, otherVenue);
        assert.deepEqual(await snapshot(), before);
        assert.equal((await call(admin, 'POST', `/families/requests/${requestId}/approve`)).status, 200);
      });

      await step(`${label}：家庭建議以別館家庭的成員為擁有者 → 409 且整筆回滾；admin 照常`, async () => {
        const other = await parent(`虛構${label}建議人`, venue);
        const idNumber = nextId();
        const body = {
          student_a_id: await student(person, idNumber), student_b_id: await student(other, idNumber),
          member_relationship: 'guardian', owner_parent_id: person.id,
        };
        const before = await snapshot();
        const denied = await call(tk, 'POST', '/families/suggestions/apply', body);
        assert.equal(denied.status, 409, JSON.stringify(denied.data));
        assert.deepEqual(denied.data, otherVenue);
        assert.deepEqual(await snapshot(), before);
        assert.equal((await call(admin, 'POST', '/families/suggestions/apply', body)).status, 200);
      });
    }

    await step('自己場館的核准申請照常成立家庭', async () => {
      const target = await parent('虛構東目標', 'ZV1');
      const applicant = await parent('虛構東申請乙', 'ZV1');
      const requestId = (await pool.query(
        `INSERT INTO family_join_requests (applicant_parent_id, target_student_id, relationship)
         VALUES ($1, $2, 'guardian') RETURNING id`, [applicant.id, await student(target, nextId())])).rows[0].id;
      const r = await call(east, 'POST', `/families/requests/${requestId}/approve`);
      assert.equal(r.status, 200, JSON.stringify(r.data));
    });

    await step('預先登記：別館家庭已過期的登記可以改掛', async () => {
      await pool.query('DELETE FROM family_pending_members');
      assert.equal((await addPending(west, westFamily, '0900000631')).status, 200);
      await pool.query(`UPDATE family_pending_members SET expires_at = NOW() - INTERVAL '1 minute'`);
      const r = await addPending(east, eastFamily, '0900000631', 'father');
      assert.equal(r.status, 200, JSON.stringify(r.data));
      const row = (await pendingOf('0900000631'))[0];
      assert.equal(row.family_id, eastFamily);
      assert.ok(row.expires_at > new Date());
    });

    await pool.query(`INSERT INTO venues (id, name, is_active) VALUES ('ZV9', '虛構停用館', FALSE)`);
    await pool.query(`INSERT INTO admin_users (id, username, password_hash, name, role)
                      VALUES ('fam-admin', 'fam-admin', 'x', '虛構管理員', 'admin'),
                             ('fam-staff', 'fam-staff', 'x', '虛構櫃台', 'staff')`);
    // 認領：東館戶長的家庭先登記手機；claimant 名下的孩子跟家裡一位孩子同身分證、同生日。
    const claimCase = async ({ venue, registeredFirst = true, createdBy = 'admin:fam-staff' }) => {
      const idNumber = nextId();
      await student(eastOwner, idNumber);
      seq += 1;
      const phone = '0900000' + seq;
      const register = () => tx((c) => familyAdmin.addPendingMember(c, {
        familyId: eastFamily, phone, relationship: 'guardian', actor: createdBy }));
      if (!registeredFirst) await register();
      const id = (await pool.query(
        `INSERT INTO parents (name, phone, primary_venue_id, line_uid, is_active) VALUES ('虛構認領人', $1, $2, $3, TRUE) RETURNING id`,
        [phone, venue, 'U' + String(seq).padStart(32, '0')])).rows[0].id;
      await student({ id }, idNumber);
      // 帳號先存在的情況：登記時操作者看不到這個帳號，直接寫入（略過「已註冊」檢查）。
      if (registeredFirst) {
        await pool.query(
          `INSERT INTO family_pending_members (family_id, phone_canonical, relationship, created_by)
           VALUES ($1, $2, 'guardian', $3)`, [eastFamily, phone, createdBy]);
      }
      return tx((c) => familyAdmin.claimPendingForParent(c, { parentId: id, phone }));
    };

    await step('認領：登記前就存在、主館不同的帳號不自動加入', async () => {
      const before = (await counts()).members;
      assert.equal(await claimCase({ venue: 'ZV2' }), null);
      assert.equal(await claimCase({ venue: 'ZV2', createdBy: 'admin:fam-nobody' }), null);
      assert.equal((await counts()).members, before);
    });

    await step('認領：登記後才註冊、同館、同區別館、沒填館別、館別停用、admin 登記的照常', async () => {
      for (const options of [
        { venue: 'ZV2', registeredFirst: false }, { venue: 'ZV1' }, { venue: 'ZV3' }, { venue: null }, { venue: 'ZV9' },
        { venue: 'ZV2', createdBy: 'admin:fam-admin' },
      ]) {
        const out = await claimCase(options);
        assert.equal(out?.result?.family_id, eastFamily, JSON.stringify(options));
      }
    });

    await step('家長清單：擁有者在別館的家庭只回 managed_elsewhere；admin 看完整摘要', async () => {
      const familyOf = async (tk, person) => {
        const r = await call(tk, 'GET', '/customer-parents');
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return r.data.find((p) => p.id === person.id)?.family;
      };
      for (const [tk, person, owner] of [[east, eastInWest, eastOwner], [west, westInEast, westOwner]]) {
        assert.deepEqual(await familyOf(tk, person), { managed_elsewhere: true });
        assert.equal((await familyOf(tk, owner)).owner_name.startsWith('虛構'), true);
        assert.equal((await familyOf(admin, person)).role, 'member');
      }
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_families_db_test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_families_' + process.pid;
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
        JWT_SECRET: 'venue-scope-families-test-secret', VENUE_SCOPE_FAMILIES_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, run.stderr || '內層檢查未通過');
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_SCOPE_FAMILIES_CHILD ? inner() : outer()).catch((err) => { console.error(err.message); process.exitCode = 1; });
