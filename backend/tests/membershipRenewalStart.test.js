process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const db = require('./helpers/testDb');
const Booking = require('../src/models/Booking');
const MembershipPass = require('../src/models/MembershipPass');

// A renewal bought before the running pass ends starts when that pass ends,
// not on the day it is paid. createBooking used to drop membershipStartDate,
// so every renewal was stored as starting on its sale date.
const app = express();
app.use(express.json());
app.use('/api/bookings', require('../src/routes/bookingRoutes'));

let server;
let baseUrl;

test.before(async () => {
  await db.start();
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.stop();
});
test.beforeEach(() => db.clear());

const post = async (body) => {
  const res = await fetch(`${baseUrl}/api/bookings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  assert.equal(res.status, 201, await res.clone().text());
  return (await res.json()).booking;
};

const renewalSale = (over = {}) => ({
  bookingId: 'OFS-TSH-50',
  isOfflineSale: true,
  saleType: 'membership',
  serviceKey: 'car-wash',
  serviceName: 'Car Wash',
  packageName: 'Monthly Membership',
  membershipName: 'Monthly Membership',
  price: 2500,
  paymentMode: 'Cash',
  date: 'December 3, 2026',
  saleDate: '2026-12-03',
  timeSlot: '12:00 PM - 12:30 PM',
  membershipStartDate: '2026-12-20',
  membershipExpiry: 'January 19, 2027',
  customerName: 'HARSH',
  vehicleNo: 'HR 26 FD 1009',
  notes: 'Renewal of OFS-TSH-1',
  ...over
});

test('a renewal sale keeps the start date it was sold with', async () => {
  const booking = await post(renewalSale());
  const saved = await Booking.findOne({ bookingId: booking.bookingId }).lean();
  assert.equal(saved.membershipStartDate, '2026-12-20');
  assert.equal(saved.saleDate, '2026-12-03');
});

test('the renewal gets its own pass for the new period', async () => {
  const booking = await post(renewalSale());
  const pass = await MembershipPass.findOne({ passId: `MEM-${booking.bookingId}` }).lean();
  assert.ok(pass, 'renewal pass was not created');
  assert.equal(pass.startDate.toISOString().slice(0, 10), '2026-12-20');
});

test('a service sale never carries a membership start date', async () => {
  const booking = await post(renewalSale({ bookingId: 'OFS-TSH-51', saleType: 'service', packageName: 'Express Wash', membershipName: '' }));
  const saved = await Booking.findOne({ bookingId: booking.bookingId }).lean();
  assert.equal(saved.membershipStartDate, '');
});
