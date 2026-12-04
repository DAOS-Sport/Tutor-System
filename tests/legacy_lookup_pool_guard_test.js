'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Pool } = require('../server/node_modules/pg');

const client = new EventEmitter();
client.release = () => {};
const originalConnect = Pool.prototype.connect;
const callbackResult = Symbol('callback result');
Pool.prototype.connect = function (callback) {
  if (typeof callback === 'function') {
    callback(null, client);
    return callbackResult;
  }
  return Promise.resolve(client);
};
process.env.LEGACY_LOOKUP_DATABASE_URL = 'postgresql://test@127.0.0.1/test';
const pool = require('../server/legacy-lookup/db').legacyPool();

test('Promise 借出的舊庫連線斷線不會因 error 事件使行程終止', async () => {
  const borrowed = await pool.connect();
  assert.equal(borrowed, client);
  assert.doesNotThrow(() => borrowed.emit('error', Object.assign(new Error('synthetic disconnect'), { code: '57P01' })));
  borrowed.release();
  assert.equal(borrowed.listenerCount('error'), 0);
});

test('callback 形式原樣交給 pg-pool', () => {
  let received;
  const result = pool.connect((err, borrowed) => { assert.equal(err, null); received = borrowed; });
  assert.equal(result, callbackResult);
  assert.equal(received, client);
  assert.equal(received.listenerCount('error'), 0);
});

test.after(async () => {
  Pool.prototype.connect = originalConnect;
  await pool.end();
  delete process.env.LEGACY_LOOKUP_DATABASE_URL;
});

