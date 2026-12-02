'use strict';
const { Pool } = require('pg');
let pool;
function legacyPool() {
  if (!process.env.LEGACY_LOOKUP_DATABASE_URL) return null;
  if (!pool) {
    pool = new Pool({ connectionString: process.env.LEGACY_LOOKUP_DATABASE_URL });
    pool.on('error', () => console.error('[legacy-lookup] 舊系統資料庫連線中斷'));
  }
  return pool;
}
module.exports = { legacyPool };
