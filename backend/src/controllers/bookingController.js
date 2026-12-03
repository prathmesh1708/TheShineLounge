const mongoose = require('mongoose');
const Booking = require('../models/Booking');
const BookingReceipt = require('../models/BookingReceipt');
const User = require('../models/User');
const { findStaffForService, notifyStaffOfBooking } = require('../utils/staffAssignment');
const { sendNotificationToUser } = require('../common/services/pushNotificationHelper');
const { tryUpsertRegisteredVehicle, syncVehicleImage } = require('../services/vehicleRegistry');
const { tryMirrorBooking, trySoftDeleteMirrors } = require('../services/salesRegistry');
const { nextSequentialId } = require('../utils/sequentialId');
const { toDisplayDate } = require('../utils/dateFormat');
const pineLabs = require('../payments/pinelabs').service;

// The one spelling of the card option that the UI and the API agree on.
const PINE_LABS = 'Pine Labs';

// Staff screens address a job by whatever id they have on hand — the Mongo _id
// for jobs pulled from the API, or the human booking id (DT-2841, B-2026-1234)
// for ones that came from local storage. Accept either instead of letting a
// non-ObjectId blow up findById with a CastError.
const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const findBookingByAnyId = async (id) => {
  if (!id) return null;
  const raw = String(id).trim();
  if (mongoose.Types.ObjectId.isValid(raw)) {
    const byObjectId = await Booking.findById(raw);
    if (byObjectId) return byObjectId;
  }
  const cleanId = raw.replace(/^MEM-/, '');
  return Booking.findOne({
    $or: [
      { bookingId: raw },
      { bookingId: cleanId },
      { bookingId: `MEM-${cleanId}` },
      { bookingId: new RegExp(`^${escapeRegex(cleanId)}$`, 'i') }
    ]
  });
};

// Receipt PDFs live in their own collection so the booking documents stay
// small; `receiptPdfBase64` on the booking is the pre-split format and is still
// read here for any row that has not been migrated yet.
// The split-out row is the newer of the two, so it wins; an un-migrated
// booking falls back to its own inline copy.
const readReceiptPdf = async (booking) => {
  if (!booking) return '';
  const stored = await BookingReceipt.findOne({ booking: booking._id }).select('pdfBase64').lean();
  if (stored && stored.pdfBase64) return stored.pdfBase64;
  return booking.receiptPdfBase64 || '';
};

const hasReceiptPdf = async (booking) => {
  if (!booking) return false;
  if (booking.receiptPdfBase64) return true;
  return Boolean(await BookingReceipt.exists({ booking: booking._id }));
};

// New receipts are written here and nowhere else. Existing bookings are never
// rewritten: a row that still carries an inline PDF keeps it, and keeps being
// served from there by readReceiptPdf, so no stored data is altered or removed.
const writeReceiptPdf = async (booking, pdfBase64) => {
  if (!booking || !pdfBase64) return;
  await BookingReceipt.findOneAndUpdate(
    { booking: booking._id },
    { $set: { pdfBase64, bookingId: booking.bookingId || '' } },
    { upsert: true }
  );
};

const isPrivileged = (user) => user && (user.role === 'admin' || user.role === 'staff');

// Legacy rows were written with whatever casing the client sent, so ownership
// is matched case-insensitively rather than on an exact string. New bookings
// are stored lower-cased (see createBooking) so this converges over time.
const ownedByFilter = (email) => ({
  customerEmail: new RegExp(`^${escapeRegex(String(email))}$`, 'i')
});

// @desc    Create a new booking
// @route   POST /api/bookings
// @access  Public (Users/Guests)
const createBooking = async (req, res) => {
  try {
    const {
      bookingId,
      serviceKey,
      serviceName,
      packageName,
      price,
      date,
      timeSlot,
      customerName,
      customerEmail,
      vehicleNo,
      vehicleType,
      items,
      pickupTime,
      expectedAt,
      status,
      location,
      phone
    } = req.body;

    if (!serviceKey || !serviceName || !packageName || price === undefined || price === null || isNaN(Number(price)) || !date || !timeSlot || !customerName) {
      return res.status(400).json({
        success: false,
        message: 'Please provide all required fields.'
      });
    }

    // Ensure live date and time if static/legacy date was passed
    const now = new Date();
    const liveDateStr = now.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' });
    const liveTimeStart = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });
    const liveTimeEnd = new Date(now.getTime() + 30 * 60000).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: true });

    const finalDate = (!date || date.includes('July 18')) ? liveDateStr : toDisplayDate(date);
    const finalTimeSlot = (!timeSlot || timeSlot === '02:00 PM - 02:30 PM') ? `${liveTimeStart} - ${liveTimeEnd}` : timeSlot;

    // Auto generate booking ID if not supplied
    const wantsOfflineSale = req.body.isOfflineSale === true ||
      String(bookingId || '').startsWith('OFS-');

    let finalBookingId = bookingId || `B-2026-${Math.floor(1000 + Math.random() * 9000)}`;

    // Offline-sale ids are minted in the browser by counting the sales it has
    // loaded, so they collide with anything that was deleted or created since.
    // The write below is an upsert, which means a collision would quietly
    // overwrite a real sale instead of failing. Allocate a genuinely free id
    // here, where the whole collection is visible.
    if (wantsOfflineSale) {
      const taken = !bookingId || (await Booking.exists({ bookingId: finalBookingId }));
      if (taken) {
        finalBookingId = await nextSequentialId(Booking, { prefix: 'OFS-TSH-' });
      }
    }

    // Route the job to whichever staff member is requested or staffed on this service
    let assignedStaff = null;
    const requestedStylistId = req.body.assignedStaffId || req.body.stylistId;
    const requestedStylist = req.body.stylist || req.body.assignedStaffName || req.body.staffName ||
      (vehicleNo && vehicleNo.includes('Stylist:') ? vehicleNo.split('Stylist:')[1].trim() : '');

    if (serviceKey === 'salon' && requestedStylistId && mongoose.Types.ObjectId.isValid(requestedStylistId)) {
      // The client sent the stylist's real id — trust it over name matching.
      assignedStaff = await User.findOne({
        _id: requestedStylistId,
        role: 'staff',
        isActive: true,
        isDeleted: { $ne: true }
      });

      var targetStaffName = assignedStaff ? assignedStaff.fullName : requestedStylist;
      var targetStaffId = assignedStaff ? assignedStaff._id : null;
    } else if (serviceKey === 'salon' && requestedStylist && !['any specialist', 'any'].includes(requestedStylist.toLowerCase().trim())) {
      // Legacy/fallback path for callers that only send a name.
      assignedStaff = await User.findOne({
        role: 'staff',
        isActive: true,
        isDeleted: { $ne: true },
        fullName: { $regex: new RegExp(`^${escapeRegex(requestedStylist.trim())}$`, 'i') }
      });

      var targetStaffName = assignedStaff ? assignedStaff.fullName : requestedStylist;
      var targetStaffId = assignedStaff ? assignedStaff._id : null;
    } else {
      assignedStaff = await findStaffForService(serviceKey);
      var targetStaffName = assignedStaff ? assignedStaff.fullName : '';
      var targetStaffId = assignedStaff ? assignedStaff._id : null;
    }

    // An offline sale paid by card may only be recorded against a payment the
    // terminal actually approved, for the amount it approved. Checked before
    // the booking is written so a rejected reference leaves nothing behind.
    let payment = null;
    if (String(req.body.paymentMode || '') === PINE_LABS) {
      try {
        payment = await pineLabs.verifyForSale({
          txnRef: req.body.pineLabsTxnRef,
          amount: Number(price) || 0,
          source: 'offline-sale'
        });
      } catch (err) {
        return res.status(err.status || 400).json({ success: false, message: err.message });
      }
    }

    const bookingData = {
      bookingId: finalBookingId,
      serviceKey,
      serviceName,
      packageName,
      price,
      date: finalDate,
      timeSlot: finalTimeSlot,
      customerName,
      // Stored lower-cased because it is the ownership key every read scopes
      // on. Mixed casing here is what forced the case-insensitive matching in
      // ownedByFilter.
      customerEmail: String(customerEmail || '').toLowerCase().trim(),
      vehicleNo: vehicleNo || '',
      vehicleType: vehicleType || '',
      vehicles: Array.isArray(req.body.vehicles) && req.body.vehicles.length > 0
        ? req.body.vehicles.map(v => ({
            plateNumber: (v.plateNumber || v.plate || '').toUpperCase().trim(),
            model: v.model || v.vehicleModel || '',
            brand: v.brand || '',
            category: v.category || 'Car',
            imageUrl: v.imageUrl || ''
          })).filter(v => Boolean(v.plateNumber))
        : (vehicleNo ? [{
            plateNumber: String(vehicleNo).toUpperCase().trim(),
            model: vehicleType || req.body.vehicleModel || '',
            brand: '',
            category: 'Car'
          }] : []),
      items: Array.isArray(items) ? items : [],
      pickupTime: pickupTime || '',
      expectedAt: expectedAt ? new Date(expectedAt) : null,
      location: location || '',
      phone: phone || '',
      ...(status ? { status } : {}),
      assignedStaffId: targetStaffId,
      assignedStaffName: targetStaffName,
      isOfflineSale: req.body.isOfflineSale !== undefined ? req.body.isOfflineSale : (finalBookingId && finalBookingId.startsWith('OFS-')),
      saleType: req.body.saleType || 'service',
      paymentMode: req.body.paymentMode || 'Cash',
      paymentStatus: 'paid',
      pineLabsTxnRef: payment ? payment.txnRef : '',
      ...(payment
        ? {
            cardDetails: {
              cardType: payment.cardType,
              last4: payment.cardLast4,
              approvalCode: payment.approvalCode,
              rrn: payment.rrn,
              acquirerName: payment.acquirerName
            }
          }
        : {}),
      vehicleModel: req.body.vehicleModel || vehicleType || '',
      saleDate: req.body.saleDate || '',
      notes: req.body.notes || '',
      membershipName: req.body.membershipName || '',
      membershipValidity: req.body.membershipValidity || '',
      membershipExpiry: req.body.membershipExpiry || '',
      // A renewal's period starts when the running pass ends, not on the sale
      // date. Without this the start sent by the client was silently dropped.
      membershipStartDate: req.body.saleType === 'membership' ? String(req.body.membershipStartDate || '') : '',
      includeGst: Boolean(req.body.includeGst),
      gstRate: Number(req.body.gstRate || 0),
      subtotal: Number(req.body.subtotal || price),
      gstAmount: Number(req.body.gstAmount || 0)
    };

    const booking = await Booking.findOneAndUpdate(
      { bookingId: finalBookingId },
      { $set: bookingData },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );

    // Point the card payment at the sale it paid for, so the same approval can
    // never be quoted on a second sale.
    if (payment) {
      await pineLabs
        .consumeForSale({ txnRef: payment.txnRef, amount: booking.price, source: 'offline-sale', sourceId: booking.bookingId })
        .catch(() => {});
    }

    if (assignedStaff) {
      await notifyStaffOfBooking(assignedStaff, booking);
    }

    // Auto-sync / upsert customer profile into User collection so offline sale & booking customers appear in Admin -> Customers
    try {
      const cleanEmail = String(customerEmail || '').toLowerCase().trim();
      const cleanPhone = String(phone || '').trim();
      const cleanName = String(customerName || '').trim();
      const cleanVehicle = String(vehicleNo || '').toUpperCase().trim();
      const numPrice = Number(price) || 0;

      const vehicleItems = (bookingData.vehicles && bookingData.vehicles.length > 0)
        ? bookingData.vehicles
        : (cleanVehicle ? [{ plateNumber: cleanVehicle, model: vehicleType || 'Car', brand: '', category: 'Car' }] : []);

      const allVehiclePlates = vehicleItems.map(v => v.plateNumber).filter(Boolean);

      const isMembership = req.body.saleType === 'membership' || 
        (packageName && (packageName.toLowerCase().includes('membership') || packageName.toLowerCase().includes('pass') || packageName.toLowerCase().includes('vip')));

      let userQuery = [];
      if (cleanEmail) userQuery.push({ email: cleanEmail });
      if (cleanPhone) userQuery.push({ mobile: cleanPhone });

      let existingUser = userQuery.length > 0 ? await User.findOne({ $or: userQuery, isDeleted: { $ne: true } }) : null;

      if (!existingUser && (cleanEmail || cleanPhone || cleanName)) {
        const bcrypt = require('bcryptjs');
        const tempPass = await bcrypt.hash('Welcome@123', 10);
        const newUserData = {
          fullName: cleanName || 'Valued Customer',
          password: tempPass,
          mobile: cleanPhone,
          role: 'user',
          totalSpent: numPrice,
          vehicles: vehicleItems.map(v => ({
            plateNumber: v.plateNumber,
            model: v.model || vehicleType || 'Car',
            brand: v.brand || '',
            category: v.category || 'Car',
            imageUrl: v.imageUrl || '',
            addedVia: 'staff'
          })),
          membership: isMembership ? {
            planName: req.body.membershipName || packageName,
            serviceKey: serviceKey || 'car-wash',
            startDate: new Date(),
            expiryDate: new Date(Date.now() + (req.body.membershipExpiry ? (new Date(req.body.membershipExpiry).getTime() - Date.now()) : 30 * 24 * 3600 * 1000)),
            status: 'Active',
            boundVehicles: allVehiclePlates
          } : undefined
        };
        if (cleanEmail) {
          newUserData.email = cleanEmail;
        }
        await User.create(newUserData);
      } else if (existingUser) {
        const updateDoc = {
          $inc: { totalSpent: numPrice },
          $set: { updatedAt: new Date() }
        };

        const currentPlates = new Set((existingUser.vehicles || []).map(v => (v.plateNumber || '').toUpperCase().trim()));
        const newVehiclesToAdd = vehicleItems.filter(v => v.plateNumber && !currentPlates.has(v.plateNumber));

        if (newVehiclesToAdd.length > 0) {
          updateDoc.$push = {
            vehicles: {
              $each: newVehiclesToAdd.map(v => ({
                plateNumber: v.plateNumber,
                model: v.model || vehicleType || 'Car',
                brand: v.brand || '',
                category: v.category || 'Car',
                imageUrl: v.imageUrl || '',
                addedVia: 'staff'
              }))
            }
          };
        }

        if (isMembership) {
          updateDoc.$set['membership.planName'] = req.body.membershipName || packageName;
          updateDoc.$set['membership.serviceKey'] = serviceKey || 'car-wash';
          updateDoc.$set['membership.startDate'] = new Date();
          updateDoc.$set['membership.expiryDate'] = new Date(Date.now() + (req.body.membershipExpiry ? (new Date(req.body.membershipExpiry).getTime() - Date.now()) : 30 * 24 * 3600 * 1000));
          updateDoc.$set['membership.status'] = 'Active';
          if (allVehiclePlates.length > 0) {
            updateDoc.$addToSet = { 'membership.boundVehicles': { $each: allVehiclePlates } };
          }
        }
        await User.updateOne({ _id: existingUser._id }, updateDoc);
      }

      // Mirror all plates into the vehicle registry the admin fleet screen reads.
      for (const v of vehicleItems) {
        if (v.plateNumber) {
          await tryUpsertRegisteredVehicle({
            plateNumber: v.plateNumber,
            brand: v.brand || '',
            model: v.model || vehicleType || 'Vehicle',
            ownerName: cleanName,
            ownerEmail: cleanEmail,
            ownerPhone: cleanPhone,
            addedVia: 'staff',
            imageUrl: v.imageUrl || ''
          });
          // Also reaches an existing plate's profile, past bookings and passes.
          if (v.imageUrl) await syncVehicleImage(v.plateNumber, v.imageUrl);
        }
      }
    } catch (syncErr) {
      console.warn('Note: Could not auto-sync customer to User collection:', syncErr.message);
    }

    // Counter sales and membership purchases also belong in their own
    // collections, which the admin and staff screens read.
    await tryMirrorBooking(booking);

    res.status(201).json({
      success: true,
      message: 'Booking created successfully.',
      booking
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while creating booking.'
    });
  }
};

// @desc    Get all bookings
// @route   GET /api/bookings
// @access  Private (customers see only their own; admin/staff see all)
const getBookings = async (req, res) => {
  try {
    const { serviceKey, assignedStaffId, mine } = req.query;
    const query = {};
    if (serviceKey) {
      query.serviceKey = serviceKey;
    }
    // `mine=true` lets a logged-in staff member pull only their own queue
    // without having to know their own id client-side.
    if (mine === 'true' && req.user) {
      query.assignedStaffId = req.user._id;
    } else if (assignedStaffId) {
      query.assignedStaffId = assignedStaffId;
    }

    // A customer only ever sees their own bookings. Scoping here rather than in
    // the client means the customer app can't be thrown off by a stale
    // localStorage identity, and no one else's bookings leave the server.
    if (!isPrivileged(req.user)) {
      const email = (req.user.email || '').toLowerCase().trim();
      // An account with no email address owns nothing. Falling through with an
      // empty pattern would match every booking whose customerEmail is ''
      // — which is every guest booking ever taken at the counter.
      if (!email) {
        return res.status(200).json({ success: true, count: 0, bookings: [] });
      }
      Object.assign(query, ownedByFilter(email));
    }

    // Paging is opt-in: a caller that asks for a `limit` gets one chunk plus
    // the cursor it needs to ask for the next. Callers that ask for nothing
    // still get the whole list, so every existing consumer keeps working.
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 0, 0), 500);
    const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

    const cursor = Booking.find(query)
      .select('-receiptPdfBase64')
      // `_id` breaks ties so a row cannot slip between pages when several
      // bookings share a createdAt.
      .sort({ createdAt: -1, _id: -1 })
      .lean();

    if (!limit) {
      const bookings = await cursor;
      return res.status(200).json({
        success: true,
        count: bookings.length,
        total: bookings.length,
        page: 1,
        limit: bookings.length,
        hasMore: false,
        bookings
      });
    }

    // `hasMore` is answered by over-fetching a single row rather than by
    // counting the collection. The admin dashboard walks this endpoint page by
    // page, and a countDocuments() per page meant a second full round trip --
    // and a full index scan -- for an answer that one extra document gives.
    // The total is still counted, but only for the first page, which is the
    // only response a client reads it from.
    const [rows, total] = await Promise.all([
      cursor.skip((page - 1) * limit).limit(limit + 1),
      page === 1 ? Booking.countDocuments(query) : Promise.resolve(null)
    ]);

    const hasMore = rows.length > limit;
    const bookings = hasMore ? rows.slice(0, limit) : rows;

    res.status(200).json({
      success: true,
      count: bookings.length,
      // Later pages report the floor the caller can already see rather than a
      // count nothing asked for; `hasMore` is what drives the paging loop.
      total: total !== null ? total : (page - 1) * limit + bookings.length,
      page,
      limit,
      hasMore,
      bookings
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while fetching bookings.'
    });
  }
};

// @desc    Get the authenticated caller's own bookings
// @route   GET /api/bookings/my-bookings
// @access  Private
//
// Unlike GET /, this never widens for staff or admins — it is always "mine".
// The customer app calls this so its result cannot silently become the whole
// table when a staff member browses the customer-facing pages as themselves.
const getMyBookings = async (req, res) => {
  try {
    const email = (req.user.email || '').toLowerCase().trim();
    if (!email) {
      return res.status(200).json({ success: true, count: 0, bookings: [] });
    }

    const query = ownedByFilter(email);
    if (req.query.serviceKey) {
      query.serviceKey = req.query.serviceKey;
    }

    const bookings = await Booking.find(query)
      .select('-receiptPdfBase64')
      .sort({ createdAt: -1 })
      .lean();

    res.status(200).json({
      success: true,
      count: bookings.length,
      bookings
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while fetching bookings.'
    });
  }
};

// @desc    Update booking details or status
// @route   PUT /api/bookings/:id
// @access  Private (Admin/Staff; a customer may only cancel their own)
const updateBooking = async (req, res) => {
  try {
    const booking = await findBookingByAnyId(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found.'
      });
    }

    // Holding a valid token used to be enough to drive any booking in the
    // system through its whole workflow — including someone else's, and
    // including marking a wash "Delivered" that never happened. A customer may
    // now only cancel a job that is theirs.
    if (!isPrivileged(req.user)) {
      const email = (req.user.email || '').toLowerCase().trim();
      const owner = (booking.customerEmail || '').toLowerCase().trim();
      if (!email || owner !== email) {
        return res.status(403).json({
          success: false,
          message: 'You can only modify your own bookings.'
        });
      }
      if (req.body.status !== 'Cancelled') {
        return res.status(403).json({
          success: false,
          message: 'Booking progress is updated by our staff. You can cancel this booking.'
        });
      }
      booking.status = 'Cancelled';
      booking.statusSource = 'customer';
      await booking.save();
      return res.status(200).json({
        success: true,
        message: 'Booking cancelled successfully.',
        booking
      });
    }

    const {
      status,
      stepIndex,
      notes,
      photoUrl,
      assignedStaffId,
      assignedStaffName,
      customerName,
      customerEmail,
      phone,
      vehicleNo,
      vehicleType,
      vehicleModel,
      serviceKey,
      serviceName,
      packageName,
      membershipName,
      price,
      subtotal,
      gstAmount,
      includeGst,
      paymentMode,
      saleDate,
      saleType,
      membershipValidity,
      membershipExpiry
    } = req.body;

    const previousStaffId = booking.assignedStaffId
      ? String(booking.assignedStaffId)
      : null;

    if (status !== undefined) booking.status = status;
    if (stepIndex !== undefined) booking.stepIndex = stepIndex;
    if (notes !== undefined) booking.notes = notes;

    if (customerName !== undefined) booking.customerName = customerName;
    if (customerEmail !== undefined) booking.customerEmail = (customerEmail || '').toLowerCase().trim();
    if (phone !== undefined) booking.phone = phone;
    if (vehicleNo !== undefined) booking.vehicleNo = (vehicleNo || '').toUpperCase().trim();
    if (vehicleType || vehicleModel) {
      booking.vehicleType = vehicleType || vehicleModel;
      booking.vehicleModel = vehicleType || vehicleModel;
    }
    if (serviceKey !== undefined) booking.serviceKey = serviceKey;
    if (serviceName !== undefined) booking.serviceName = serviceName;
    if (packageName || membershipName) {
      booking.packageName = packageName || membershipName;
      if (saleType === 'membership' || membershipName) {
        booking.membershipName = packageName || membershipName;
      }
    }
    if (price !== undefined) {
      booking.price = Number(price) || 0;
      booking.total = Number(price) || 0;
    }
    if (subtotal !== undefined) booking.subtotal = Number(subtotal) || 0;
    if (gstAmount !== undefined) {
      booking.gstAmount = Number(gstAmount) || 0;
      booking.gst = Number(gstAmount) || 0;
    }
    if (includeGst !== undefined) booking.includeGst = Boolean(includeGst);
    if (paymentMode !== undefined) booking.paymentMode = paymentMode;
    if (saleDate !== undefined) {
      booking.saleDate = saleDate;
      // `date` is the display string, never the raw ISO value -- see utils/dateFormat.
      booking.date = toDisplayDate(req.body.date || saleDate);
    } else if (req.body.date !== undefined) {
      booking.date = toDisplayDate(req.body.date);
    }
    if (saleType !== undefined) booking.saleType = saleType;
    if (membershipValidity !== undefined) booking.membershipValidity = membershipValidity;
    if (membershipExpiry !== undefined) booking.membershipExpiry = membershipExpiry;
    if (req.body.membershipStartDate !== undefined || req.body.startDate !== undefined) {
      booking.membershipStartDate = req.body.membershipStartDate || req.body.startDate;
    }
    if (req.body.membershipStatus !== undefined) {
      booking.membershipStatus = req.body.membershipStatus;
    }
    if (req.body.washesUsed !== undefined) {
      booking.washesUsed = Number(req.body.washesUsed);
    }

    if (assignedStaffId !== undefined || assignedStaffName !== undefined) {
      if (assignedStaffId && !assignedStaffName) {
        const foundStaff = await User.findById(assignedStaffId);
        booking.assignedStaffId = assignedStaffId;
        booking.assignedStaffName = foundStaff ? foundStaff.fullName : '';
      } else if (!assignedStaffId && assignedStaffName) {
        const foundStaff = await User.findOne({
          role: 'staff',
          fullName: { $regex: new RegExp(`^${escapeRegex(assignedStaffName.trim())}$`, 'i') }
        });
        booking.assignedStaffId = foundStaff ? foundStaff._id : null;
        booking.assignedStaffName = assignedStaffName;
      } else {
        booking.assignedStaffId = assignedStaffId || null;
        booking.assignedStaffName = assignedStaffName || '';
      }
    }

    // Append photo if uploaded
    if (photoUrl) {
      booking.photos.push(photoUrl);
    }

    await booking.save();
    await tryMirrorBooking(booking);

    // Admin moved this job to a different staff member — tell the new owner.
    const newStaffId = booking.assignedStaffId ? String(booking.assignedStaffId) : null;
    if (newStaffId && newStaffId !== previousStaffId) {
      await notifyStaffOfBooking(
        { _id: booking.assignedStaffId, fullName: booking.assignedStaffName },
        booking
      );
    }

    // Dispatch FCM Push Notification to Customer if user account is attached
    if (status !== undefined && booking.user) {
      sendNotificationToUser(booking.user, {
        title: `Booking Update: ${booking.bookingId}`,
        body: `Your ${booking.serviceName} booking status is now "${booking.status}".`,
        data: {
          type: 'booking_update',
          bookingId: booking.bookingId,
          status: booking.status,
          link: '/bookings'
        }
      }).catch(err => console.warn('FCM Push notification warning:', err.message));
    }

    res.status(200).json({
      success: true,
      message: 'Booking updated successfully.',
      booking
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while updating booking.'
    });
  }
};

// @desc    Delete a booking
// @route   DELETE /api/bookings/:id
// @access  Private (Admin Only)
const deleteBooking = async (req, res) => {
  try {
    const booking = await findBookingByAnyId(req.params.id);

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: 'Booking not found.'
      });
    }

    await trySoftDeleteMirrors(booking);
    await booking.deleteOne();

    res.status(200).json({
      success: true,
      message: 'Booking deleted successfully.'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message || 'Server error while deleting booking.'
    });
  }
};

// @desc    Get public receipt for booking / offline sale
// @route   GET /api/bookings/receipt/:id
// @access  Public
const getPublicReceipt = async (req, res) => {
  try {
    const booking = await findBookingByAnyId(req.params.id);
    if (!booking) {
      return res.status(404).json({ success: false, message: 'Receipt not found' });
    }
    res.json({
      success: true,
      data: {
        id: booking.bookingId || booking._id,
        bookingId: booking.bookingId,
        serviceKey: booking.serviceKey,
        serviceName: booking.serviceName,
        packageName: booking.packageName,
        price: booking.price,
        date: booking.date,
        timeSlot: booking.timeSlot,
        customerName: booking.customerName,
        customerEmail: booking.customerEmail,
        phone: booking.phone,
        vehicleNo: booking.vehicleNo,
        vehicleType: booking.vehicleType,
        vehicleModel: booking.vehicleModel,
        status: booking.status,
        paymentStatus: booking.paymentStatus,
        paymentMode: booking.paymentMode,
        isOfflineSale: booking.isOfflineSale,
        saleType: booking.saleType,
        membershipName: booking.membershipName || '',
        membershipExpiry: booking.membershipExpiry,
        membershipValidity: booking.membershipValidity,
        saleDate: booking.saleDate || booking.date,
        notes: booking.notes || '',
        hasPdf: await hasReceiptPdf(booking)
      }
    });
  } catch (error) {
    console.error('Error fetching public receipt:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch receipt' });
  }
};

// @desc    Save pre-generated PDF receipt base64 string
// @route   POST /api/bookings/receipt/:id/pdf
// @access  Public
const saveReceiptPdf = async (req, res) => {
  try {
    let booking = await findBookingByAnyId(req.params.id);
    const { pdfBase64, saleData } = req.body;

    // If the booking does not exist yet (e.g. offline sale recorded before API sync), auto-create it
    if (!booking && saleData) {
      const bId = req.params.id || saleData.id || saleData.bookingId;
      const sKey = saleData.serviceKey || 'car-wash';
      const sName = saleData.serviceName || (sKey === 'car-detailing' ? 'Car Detailing' : 'Car Wash');
      const pName = saleData.packageName || saleData.membershipName || (saleData.saleType === 'membership' ? 'Monthly Membership' : 'Standard Service');
      const cleanPrice = Number(String(saleData.price || saleData.total || saleData.amount || 0).replace(/[^0-9.]/g, '')) || 0;

      booking = await Booking.create({
        bookingId: bId,
        serviceKey: sKey,
        serviceName: sName,
        packageName: pName,
        price: cleanPrice,
        date: saleData.date || new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric' }),
        timeSlot: saleData.timeSlot || '09:00 AM - 09:30 AM',
        customerName: saleData.customerName || saleData.customer || 'Valued Customer',
        customerEmail: String(saleData.customerEmail || saleData.email || '').toLowerCase().trim(),
        phone: saleData.phone || saleData.mobile || '',
        vehicleNo: String(saleData.vehicleNo || '').toUpperCase().trim(),
        vehicleType: saleData.vehicleModel || saleData.vehicleType || '',
        vehicleModel: saleData.vehicleModel || saleData.vehicleType || '',
        status: 'Completed',
        isOfflineSale: true,
        saleType: saleData.saleType || (saleData.membershipName ? 'membership' : 'service'),
        membershipName: saleData.membershipName || (saleData.saleType === 'membership' ? pName : ''),
        membershipExpiry: saleData.membershipExpiry || '',
        membershipValidity: saleData.membershipValidity || '',
        paymentMode: saleData.paymentMode || 'Cash',
        notes: saleData.notes || ''
      });

      await writeReceiptPdf(booking, pdfBase64);
      return res.json({ success: true, message: 'Receipt created and PDF saved', bookingId: booking.bookingId });
    }

    if (!booking) {
      return res.status(404).json({ success: false, message: 'Receipt not found' });
    }
    if (pdfBase64) {
      await writeReceiptPdf(booking, pdfBase64);
    }
    res.json({ success: true, message: 'Receipt PDF saved' });
  } catch (error) {
    console.error('Error saving receipt PDF:', error);
    res.status(500).json({ success: false, message: 'Failed to save receipt PDF' });
  }
};

// @desc    Direct PDF file stream download
// @route   GET /api/bookings/receipt/:id/pdf
// @access  Public
const streamReceiptPdf = async (req, res) => {
  try {
    const booking = await findBookingByAnyId(req.params.id);
    const pdfBase64 = await readReceiptPdf(booking);
    if (!pdfBase64) {
      return res.status(404).json({ success: false, message: 'Receipt PDF not available directly' });
    }
    const buffer = Buffer.from(pdfBase64, 'base64');
    const receiptNo = booking.bookingId || req.params.id;
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Invoice-${receiptNo}.pdf"`);
    res.setHeader('Content-Length', buffer.length);
    res.send(buffer);
  } catch (error) {
    console.error('Error streaming receipt PDF:', error);
    res.status(500).json({ success: false, message: 'Failed to stream receipt PDF' });
  }
};

module.exports = {
  createBooking,
  getBookings,
  getMyBookings,
  updateBooking,
  deleteBooking,
  getPublicReceipt,
  saveReceiptPdf,
  streamReceiptPdf
};

