const { test } = require('node:test');
const assert = require('node:assert/strict');
const { scheduleWarnings, requireAcceptance } = require('../services/organiserScheduleWarnings.service');
const now = new Date('2030-06-10T12:00:00Z');
const venue = { availability: { advanceNotice: { days: 3, sameDayCutoffTime: '12:00' }, bookingWindow: 1, preparationTime: 2, unavailableDates: [{ date: '2030-06-15', bookingId: 'other' }] } };
test('notice and cutoff are warnings with affected dates', () => {
 const w = scheduleWarnings(venue, [{ date: '2030-06-10' }], 'day', { now });
 assert.deepEqual(w.map(x => x.code), ['ADVANCE_NOTICE', 'SAME_DAY_CUTOFF']);
 assert.ok(w.every(x => x.date === '2030-06-10'));
});
test('prep is overridable but actual overlap and past dates are blocked', () => {
 assert.ok(scheduleWarnings(venue, [{ date: '2030-06-14' }], 'day', { now }).some(w => w.code === 'PREPARATION_TIME'));
 assert.throws(() => scheduleWarnings(venue, [{ date: '2030-06-15' }], 'day', { now }), /available/);
 assert.throws(() => scheduleWarnings(venue, [{ date: '2030-06-09' }], 'day', { now }), /passed/);
});
test('venue and platform horizons produce separate warnings', () => {
 const w = scheduleWarnings(venue, [{ date: '2030-08-01' }], 'day', { now, platformLast: '2030-07-20' });
 assert.deepEqual(w.map(x => x.code), ['BOOKING_WINDOW', 'PLATFORM_WINDOW']);
});
test('hourly prep, operating hours and minimum can be reviewed', () => {
 const v = { basePrice: { unit: 'hour', minDuration: 2 }, availability: { preparationTime: 2, minDuration: 2, operationalHours: { open: '09:00', close: '18:00' }, unavailableSlots: [{ date: '2030-06-20', startTime: '10:00', endTime: '12:00' }] } };
 const w = scheduleWarnings(v, [{ date: '2030-06-20', startTime: '08:00', endTime: '09:00' }], 'hour', { now });
 for (const code of ['PREPARATION_TIME', 'OPERATING_HOURS', 'MINIMUM_HOURS', 'DURATION_LIMIT']) assert.ok(w.some(x => x.code === code), code);
});
test('acceptance binds warning details, dates and venue revision', () => {
 const v = { _id: 'v', updatedAt: 'one' }, changes = [{ date: '2030-06-20' }], w = [{ code: 'PREPARATION_TIME', message: 'Review' }];
 let token;
 assert.throws(() => requireAcceptance(v, changes, w), e => { token = e.reviewToken; return e.code === 'SCHEDULE_REVIEW_REQUIRED'; });
 assert.doesNotThrow(() => requireAcceptance(v, changes, w, token));
 assert.throws(() => requireAcceptance({ ...v, updatedAt: 'two' }, changes, w, token));
 assert.throws(() => requireAcceptance(v, [{ date: '2030-06-21' }], w, token));
});
test('new manual booking retry succeeds across regenerated bookingId while still binding venue state, slot details, and warnings', () => {
 const v = { _id: 'venue-1', updatedAt: '2026-12-21T10:00:00.000Z' };
 const rowBase = { date: '2026-12-22', startTime: '00:00', endTime: '04:00', type: 'MANUAL', bookingUnit: 'hour', clientName: 'Ada', totalPrice: 4000, depositAmount: 0, paymentStatus: 'pending' };
 const warningBase = { code: 'OPERATING_HOURS', date: '2026-12-22', message: '2026-12-22 00:00-04:00 is outside operating hours (06:00-24:00).' };

 const attempt1Id = 'manual-aaaaaaaaaaaaaaaa';
 const attempt2Id = 'manual-bbbbbbbbbbbbbbbb';
 const strip = rows => rows.map(({ bookingId: _ignored, ...rest }) => rest);

 const attempt1Rows = [{ ...rowBase, bookingId: attempt1Id }];
 const attempt1Warnings = [{ ...warningBase, bookingId: attempt1Id }];
 let reviewToken;
 assert.throws(
  () => requireAcceptance(v, [{ bookingId: attempt1Id, rows: attempt1Rows }], attempt1Warnings, undefined, {
   hashChanges: [{ rows: strip(attempt1Rows) }],
   hashWarnings: [{ ...warningBase }],
  }),
  e => {
   reviewToken = e.reviewToken;
   return e.code === 'SCHEDULE_REVIEW_REQUIRED' && e.warnings[0].bookingId === attempt1Id;
  },
 );

 // Retry with a freshly generated random bookingId succeeds
 const attempt2Rows = [{ ...rowBase, bookingId: attempt2Id }];
 const attempt2Warnings = [{ ...warningBase, bookingId: attempt2Id }];
 assert.doesNotThrow(() =>
  requireAcceptance(v, [{ bookingId: attempt2Id, rows: attempt2Rows }], attempt2Warnings, reviewToken, {
   hashChanges: [{ rows: strip(attempt2Rows) }],
   hashWarnings: [{ ...warningBase }],
  }),
 );

 // Changing venue updatedAt, slot time, or warning still rejects
 assert.throws(() =>
  requireAcceptance({ ...v, updatedAt: '2026-12-21T10:01:00.000Z' }, [{ bookingId: attempt2Id, rows: attempt2Rows }], attempt2Warnings, reviewToken, {
   hashChanges: [{ rows: strip(attempt2Rows) }],
   hashWarnings: [{ ...warningBase }],
  }),
  { code: 'SCHEDULE_REVIEW_REQUIRED' },
 );
 const changedRows = [{ ...rowBase, endTime: '05:00', bookingId: attempt2Id }];
 assert.throws(() =>
  requireAcceptance(v, [{ bookingId: attempt2Id, rows: changedRows }], attempt2Warnings, reviewToken, {
   hashChanges: [{ rows: strip(changedRows) }],
   hashWarnings: [{ ...warningBase }],
  }),
  { code: 'SCHEDULE_REVIEW_REQUIRED' },
 );
 assert.throws(() =>
  requireAcceptance(v, [{ bookingId: attempt2Id, rows: attempt2Rows }], attempt2Warnings, reviewToken, {
   hashChanges: [{ rows: strip(attempt2Rows) }],
   hashWarnings: [{ ...warningBase, message: 'changed' }],
  }),
  { code: 'SCHEDULE_REVIEW_REQUIRED' },
 );
});
