const test = require('node:test');
const assert = require('node:assert/strict');
const Cron = require('../cron');

const next = (expression, from = '2026-12-29T06:31:20Z') => Cron.next(expression, new Date(from))?.toISOString();

test('finds the next run in UTC', () => {
  assert.equal(next('0 9 * * 1-5'), '2026-12-29T09:00:00.000Z');
  assert.equal(next('0 9 * * 1-5', '2027-01-01T09:00:00Z'), '2027-01-04T09:00:00.000Z');
  assert.equal(next('*/15 * * * *'), '2026-12-29T06:45:00.000Z');
  assert.equal(next('@daily'), '2026-12-30T00:00:00.000Z');
  assert.equal(next('0 0 29 2 *'), '2028-02-29T00:00:00.000Z');
  assert.equal(next('30 8 1 jan,jul *'), '2027-01-01T08:30:00.000Z');
  assert.equal(next('0 0 30 2 *'), undefined);
});

test('matches a day or a weekday when both are given, and Sunday as 0 or 7', () => {
  assert.equal(Cron.matches('0 0 13 * 5', new Date('2027-01-01T00:00:00Z')), true);
  assert.equal(Cron.matches('0 0 13 * 5', new Date('2027-01-13T00:00:00Z')), true);
  assert.equal(Cron.matches('0 0 13 * 5', new Date('2027-01-14T00:00:00Z')), false);
  for (const sunday of ['0', '7', 'sun']) assert.equal(Cron.matches(`0 0 * * ${sunday}`, new Date('2027-01-03T00:00:00Z')), true);
});

test('rejects schedules that are not valid', () => {
  for (const expression of ['', '* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '5-1 * * * *', '*/0 * * * *', '*-5 * * * *', 'a * * * *', '@yearly']) assert.throws(() => Cron.parse(expression), Error, expression);
});
