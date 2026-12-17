import test from 'node:test';
import assert from 'node:assert/strict';
import { __test } from '../worker/router-site.js';

test('normalizePhone Sudan default +249', () => {
  assert.equal(__test.normalizePhone('0912345678'), '+249912345678');
  assert.equal(__test.normalizePhone('912345678'), '+249912345678');
  assert.equal(__test.normalizePhone('+249 912 345 678'), '+249912345678');
  assert.equal(__test.normalizePhone('00249912345678'), '+249912345678');
  assert.equal(__test.normalizePhone('+966512345678'), '+966512345678');
  assert.equal(__test.normalizePhone('123'), null);
  assert.equal(__test.normalizePhone(''), null);
});
