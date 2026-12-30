import { createHash, timingSafeEqual } from 'node:crypto';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

describe('comparacion de token', () => {
  it('timingSafeEqual acepta el mismo resumen y rechaza otro', () => {
    const a = createHash('sha256').update('a'.repeat(32)).digest();
    const b = createHash('sha256').update('a'.repeat(32)).digest();
    const c = createHash('sha256').update('b'.repeat(32)).digest();
    assert.equal(timingSafeEqual(a, b), true);
    assert.equal(timingSafeEqual(a, c), false);
  });
});

describe('host local', () => {
  it('solo 127.0.0.1 y localhost', () => {
    const ok = (h) => h === '127.0.0.1:5690' || h === 'localhost:5690' || h === '127.0.0.1' || h === 'localhost';
    assert.equal(ok('127.0.0.1:5690'), true);
    assert.equal(ok('localhost:5690'), true);
    assert.equal(ok('example.test:5690'), false);
  });
});
