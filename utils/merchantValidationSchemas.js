const Joi = require("joi");

const objectIdPattern = /^[0-9a-fA-F]{24}$/;

const merchantSignupSchema = Joi.object({
  firstName: Joi.string().trim().min(2).max(50).required(),
  surname: Joi.string().trim().min(2).max(50).required(),
  email: Joi.string().trim().lowercase().email().required(),
  password: Joi.string()
    .min(6)
    .when("authProvider", {
      is: "local",
      then: Joi.required(),
      otherwise: Joi.optional().allow("", null),
    }),
  dob: Joi.date().required(),
  phoneNumber: Joi.string().trim().max(30).allow("", null).optional(),
  businessName: Joi.string().trim().min(2).max(120).required(),
  outletAddress: Joi.string().trim().max(250).allow("", null).optional(),
  authProvider: Joi.string().valid("local", "google", "apple").default("local"),
  googleId: Joi.string().when("authProvider", {
    is: "google",
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  googleSignupToken: Joi.string().when("authProvider", {
    is: "google",
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  appleId: Joi.string().when("authProvider", {
    is: "apple",
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  appleSignupToken: Joi.string().when("authProvider", {
    is: "apple",
    then: Joi.required(),
    otherwise: Joi.forbidden(),
  }),
  emailVerificationToken: Joi.string()
    .hex()
    .length(64)
    .allow("", null)
    .when("authProvider", {
      is: "local",
      then: Joi.optional(),
      otherwise: Joi.forbidden(),
    }),
});

const merchantActivateSchema = Joi.object({
  email: Joi.string().trim().lowercase().email().required(),
  password: Joi.string().required(),
  businessName: Joi.string().trim().min(2).max(120).required(),
  outletAddress: Joi.string().trim().max(250).allow("", null).optional(),
  phoneNumber: Joi.string().trim().max(30).allow("", null).optional(),
});

const merchantProfileUpdateSchema = Joi.object({
  firstName: Joi.string().trim().min(2).max(50).optional(),
  surname: Joi.string().trim().min(2).max(50).optional(),
  phoneNumber: Joi.string().trim().max(30).allow("", null).optional(),
  businessName: Joi.string().trim().min(2).max(120).optional(),
  outletAddress: Joi.string().trim().max(250).allow("", null).optional(),
}).min(1);

const guestDetailsSchema = Joi.object({
  fullName: Joi.string().trim().min(2).max(120).required(),
  phoneNumber: Joi.string().trim().min(5).max(30).required(),
  email: Joi.string().trim().lowercase().email().allow("", null).optional(),
});

const merchantEventSaleSchema = Joi.object({
  eventId: Joi.string().pattern(objectIdPattern).required(),
  items: Joi.array()
    .items(
      Joi.object({
        product: Joi.string().pattern(objectIdPattern).required(),
        quantity: Joi.number().integer().min(1).max(1000).required(),
        pricePerUnit: Joi.number().integer().min(0).optional(),
      }),
    )
    .min(1)
    .required(),
  paymentMethod: Joi.string().valid("CARD", "FREE").required(),
  settlementSource: Joi.string().valid("GATEWAY", "WALLET", "FREE").default("GATEWAY"),
  customerPaymentMethod: Joi.string().valid("CASH", "POS", "TRANSFER", "OTHER").required(),
  guestDetails: guestDetailsSchema.required(),
  idempotencyKey: Joi.string().pattern(/^[a-zA-Z0-9_-]{16,100}$/).required(),
  notes: Joi.string().trim().max(500).allow("", null).optional(),
});

const merchantVenueQuoteSchema = Joi.object({
  eventCenterId: Joi.string().pattern(objectIdPattern).required(),
  bookingUnit: Joi.string().valid("hour", "day").required(),
  selectedDates: Joi.array()
    .items(
      Joi.object({
        date: Joi.alternatives().try(Joi.string().required(), Joi.date().required()).required(),
        startTime: Joi.string().pattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
        endTime: Joi.string().pattern(/^(?:[01]\d|2[0-4]):[0-5]\d$/).optional(),
      }),
    )
    .min(1)
    .required(),
});

const merchantVenueSaleSchema = Joi.object({
  eventCenterId: Joi.string().pattern(objectIdPattern).required(),
  bookingUnit: Joi.string().valid("hour", "day").required(),
  selectedDates: Joi.array()
    .items(
      Joi.object({
        date: Joi.alternatives().try(Joi.string().required(), Joi.date().required()).required(),
        startTime: Joi.string().pattern(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
        endTime: Joi.string().pattern(/^(?:[01]\d|2[0-4]):[0-5]\d$/).optional(),
      }),
    )
    .min(1)
    .required(),
  settlementSource: Joi.string().valid("GATEWAY", "WALLET").default("GATEWAY"),
  customerPaymentMethod: Joi.string().valid("CASH", "POS", "TRANSFER", "OTHER").required(),
  guestDetails: guestDetailsSchema.required(),
});

module.exports = {
  merchantSignupSchema,
  merchantActivateSchema,
  merchantProfileUpdateSchema,
  merchantEventSaleSchema,
  merchantVenueQuoteSchema,
  merchantVenueSaleSchema,
};

