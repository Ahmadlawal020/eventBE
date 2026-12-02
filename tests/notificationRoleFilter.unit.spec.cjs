const test = require("node:test");
const assert = require("node:assert/strict");
const {
  NOTIFICATION_CATEGORIES,
  NOTIFICATION_TYPES,
  NOTIFICATION_ROLES,
  isChannelEnabled,
  resolveNotificationRole,
} = require("../constants/notificationTypes");

test("resolveNotificationRole classifies organiser notifications correctly", () => {
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_REQUEST, data: { screen: "BookingReview" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_REVIEW_REMINDER, data: { screen: "BookingReview" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_CREATED, title: "New Ticket Sale!", data: { screen: "EventDetails" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_CREATED, title: "New Venue Booking!", data: { screen: "BookingDetails", eventCenterId: "v1" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_UPDATE, data: { screen: "VenueBookingOperations" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_CANCELLED, data: { screen: "OrganiserVenueRefund" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.ORGANISER_REFUND_DUE, data: { screen: "OrganiserRefunds" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.CO_ORGANISER_ACCEPTED, data: { screen: "CoOrganiserList" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.STAFF_LEFT, data: { screen: "StaffList" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.VENUE_SESSION_REMINDER, data: { screen: "VenueBookingOperations" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.ANNOUNCEMENT, data: { targetGroup: "organisers" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.ANNOUNCEMENT, data: { targetGroup: "staff" } }),
    NOTIFICATION_ROLES.STAFF
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.MESSAGE_RECEIVED, targetRole: "organiser", data: { screen: "ChatScreen" } }),
    NOTIFICATION_ROLES.ORGANISER
  );
});

test("resolveNotificationRole classifies user/client notifications correctly", () => {
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.TICKET_PURCHASED, data: { screen: "Tickets" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_CONFIRMED, data: { screen: "TicketDetails" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_CREATED, title: "Booking Request Submitted", data: { screen: "BookingDetails" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_UPDATE, data: { screen: "TicketDetails" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.BOOKING_CANCELLED, data: { screen: "VenueRefundDetails" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.ORGANISER_REFUND_MARKED_PAID, data: { screen: "RefundDetails" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.TICKET_TRANSFER_REQUEST, data: { screen: "TransferReview" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.CO_ORGANISER_INVITATION, data: { screen: "CoOrganiserInvite" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.STAFF_INVITATION, data: { screen: "StaffInvite" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.VENUE_SESSION_REMINDER, data: { screen: "ManualVenueBooking" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.MESSAGE_RECEIVED, targetRole: "user", data: { screen: "ChatScreen" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.MESSAGE_RECEIVED, data: { screen: "ChatScreen" } }),
    null
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.KYC_APPROVED, data: { screen: "IdentityVerification" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.KYC_REJECTED, data: { screen: "IdentityVerification" } }),
    NOTIFICATION_ROLES.USER
  );
  assert.equal(
    resolveNotificationRole({ type: NOTIFICATION_TYPES.LEGAL_IDENTITY_UPDATED, data: { screen: "PersonalInfo" } }),
    NOTIFICATION_ROLES.USER
  );
});

test("isChannelEnabled bypasses category opt-out for essential security and refund notices", () => {
  const mutedAll = {
    channels: { push: false, email: false, sms: false },
    categories: { newsAndUpdates: false, tickets: false, promotions: false, offersAndPromotions: false },
  };
  for (const essentialType of [
    NOTIFICATION_TYPES.KYC_APPROVED,
    NOTIFICATION_TYPES.KYC_REJECTED,
    NOTIFICATION_TYPES.LEGAL_IDENTITY_UPDATED,
    NOTIFICATION_TYPES.EVENT_CANCELLED,
    NOTIFICATION_TYPES.ORGANISER_REFUND_DUE,
    NOTIFICATION_TYPES.ORGANISER_REFUND_MARKED_PAID,
  ]) {
    assert.equal(isChannelEnabled(mutedAll, NOTIFICATION_CATEGORIES.SYSTEM, "in_app", essentialType), true);
    assert.equal(isChannelEnabled(mutedAll, NOTIFICATION_CATEGORIES.SYSTEM, "email", essentialType), true);
    assert.equal(isChannelEnabled(mutedAll, NOTIFICATION_CATEGORIES.SYSTEM, "push", essentialType), false);
    assert.equal(
      isChannelEnabled(
        { channels: { push: true, email: false }, categories: { newsAndUpdates: false, tickets: false } },
        NOTIFICATION_CATEGORIES.SYSTEM,
        "push",
        essentialType
      ),
      true
    );
  }

  assert.equal(
    isChannelEnabled(
      { channels: { push: true, email: true }, categories: { offersAndPromotions: false } },
      NOTIFICATION_CATEGORIES.PROMOTIONS,
      "push",
      NOTIFICATION_TYPES.PROMOTION
    ),
    false
  );
  assert.equal(
    isChannelEnabled(
      { channels: { push: false, email: true }, categories: { bookings: true } },
      NOTIFICATION_CATEGORIES.BOOKINGS,
      "push",
      NOTIFICATION_TYPES.BOOKING_CONFIRMED
    ),
    false
  );
});
