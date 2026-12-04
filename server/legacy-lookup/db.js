'use strict';
const { Pool } = require('pg');
const { verifiedConnectionString, guardCheckedOutClient } = require('../models/db');
let pool;
function legacyPool() {
  if (!process.env.LEGACY_LOOKUP_DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({ connectionString: verifiedConnectionString(process.env.LEGACY_LOOKUP_DATABASE_URL) });
    pool.on('error', () => console.error('[legacy-lookup] 舊系統資料庫連線中斷'));
    const connect = pool.connect.bind(pool);
    pool.connect = (...args) => typeof args[0] === 'function' ? connect(...args) : connect(...args).then(guardCheckedOutClient);
  }
  return pool;
}
module.exports = { legacyPool };
