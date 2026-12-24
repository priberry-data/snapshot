import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonicalCondition as c } from '../src/expr.mjs';

test('brackets inside a chain of one operator do not matter', () => {
  assert.equal(c('(((a >= 1) AND (a <= 9)) AND (b = 2))'), c('((a >= 1) AND (a <= 9) AND (b = 2))'));
  assert.equal(c('((a = 1) OR ((b = 2) OR (c = 3)))'), c('((a = 1) OR (b = 2) OR (c = 3))'));
  assert.equal(c(null), null);
});

test('anything that changes the meaning still shows', () => {
  const different = [
    ['((a OR b) AND c)', '(a OR (b AND c))'],
    ['(a AND b)', '(a OR b)'],
    ['(a AND b AND c)', '(a AND b)'],
    ['(NOT (a AND b))', '((NOT a) AND b)'],
    ["(name = 'x AND y')", "(name = 'x  AND y')"],
    ["(name = '(a)')", "(name = 'a')"],
    ['(f(a) = b)', '(f = b)'],
    ['(f(a, b) = c)', '(f(b, a) = c)'],
    ['(auth.uid() = user_id)', '(auth.uid() = owner_id)'],
    ['true', null],
    ['(a AND (EXISTS ( SELECT 1 FROM t WHERE (x AND y))))', '(a AND (EXISTS ( SELECT 1 FROM t WHERE x)) AND y)'],
    ['("A" = 1)', '("a" = 1)'],
    ['((a AND b) = c)', '(a AND b = c)'],
  ];
  for (const [x, y] of different) assert.notEqual(c(x), c(y), `${x} / ${y}`);
});
