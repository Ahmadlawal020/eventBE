const PDFDocument = require("pdfkit");
const { formatCsvRow, formatDateForCsv } = require("./csvExport.service");
const { paymentSummary } = require("./bookingOperations.service");

function formatBookingDatesSummary(dates = [], unit = "day") {
  if (!Array.isArray(dates) || dates.length === 0) return "";
  return dates
    .map((d) => {
      const iso = d?.date ? new Date(d.date).toISOString().slice(0, 10) : "";
      if (unit === "hour" && d?.startTime && d?.endTime) {
        return `${iso} ${d.startTime}-${d.endTime}`;
      }
      return iso;
    })
    .filter(Boolean)
    .join(" | ");
}

/**
 * Generate RFC 4180 CSV export for Event Center bookings (platform + manual)
 * including financial reconciliation, security deposit, check-in, and handover notes.
 */
function formatVenueBookingsCsv({
  bookings = [],
  operationsByBookingId = new Map(),
  hasFinancePerm = true,
}) {
  const headers = [
    "Booking Reference",
    "Ticket Number",
    "Venue",
    "Booking Type",
    "Mode",
    "Guest Name",
    "Guest Email",
    "Guest Phone",
    "Schedule Dates",
    "Unit",
    "Duration",
    "Booking Status",
    "Payment Status",
    ...(hasFinancePerm
      ? [
          "Currency",
          "Agreed Price",
          "Platform Fee",
          "Organiser Net",
          "Paid To Date",
          "Balance Due",
          "Payment Due Date",
          "Overdue",
          "Security Deposit Held",
        ]
      : []),
    "Checked In",
    "Check-In Method",
    "Event Purpose",
    "Expected Guests",
    "Handover Cleaned",
    "Overtime Minutes",
    "Damage Notes",
    "Created At",
  ];

  const lines = ["\uFEFF" + formatCsvRow(headers)];

  for (const b of bookings) {
    const bookingKey = String(b.bookingId || b._id);
    const ops = operationsByBookingId.get(bookingKey) || {};
    const summary = hasFinancePerm ? paymentSummary(b, ops) : null;
    const isManual = b.bookingType === "MANUAL" || bookingKey.startsWith("manual-");
    const handovers = Array.isArray(ops.handovers) ? ops.handovers : [];
    const latestHandover = handovers.length ? handovers[handovers.length - 1] : null;
    const totalOvertime = handovers.reduce((sum, h) => sum + Number(h.overtimeMinutes || 0), 0);
    const damageNotes = handovers
      .map((h) => h.damageNotes)
      .filter(Boolean)
      .join(" ; ");

    const checkedIn =
      b.attendance?.summary?.attended > 0 || b.checkIn?.isCheckedIn ? "Yes" : "No";
    const checkInMethod =
      b.checkIn?.method ||
      b.attendance?.sessions?.find((s) => s.status === "ATTENDED")?.audit?.slice(-1)?.[0]?.method ||
      "";

    const row = [
      bookingKey,
      b.ticketNumber || "",
      b.venueSnapshot?.venueName || b.eventCenter?.venueName || "",
      isManual ? "MANUAL" : "PLATFORM",
      b.bookingMode || (isManual ? "DIRECT" : "INSTANT"),
      b.guestName || b.guestDetails?.fullName || "",
      b.guestEmail || b.guestDetails?.email || "",
      b.guestPhone || b.guestDetails?.phoneNumber || "",
      formatBookingDatesSummary(b.dates || b.selectedDates, b.bookingUnit),
      b.bookingUnit || "day",
      b.duration || (b.dates || b.selectedDates || []).length || 1,
      b.status || "",
      b.paymentStatus || "",
      ...(hasFinancePerm && summary
        ? [
            summary.currency || b.totalPrice?.currency || "NGN",
            (summary.totalMinor / 100).toFixed(2),
            (summary.platformFeeMinor / 100).toFixed(2),
            (summary.organiserTotalMinor / 100).toFixed(2),
            (summary.paidMinor / 100).toFixed(2),
            (summary.balanceMinor / 100).toFixed(2),
            ops.paymentDueDate ? new Date(ops.paymentDueDate).toISOString().slice(0, 10) : "",
            summary.overdue ? "Yes" : "No",
            (summary.securityMinor / 100).toFixed(2),
          ]
        : []),
      checkedIn,
      checkInMethod,
      ops.eventPurpose || "",
      ops.guestCount != null ? ops.guestCount : "",
      latestHandover ? (latestHandover.cleaned ? "Yes" : "No") : "",
      totalOvertime || "",
      damageNotes,
      formatDateForCsv(b.createdAt),
    ];

    lines.push(formatCsvRow(row));
  }

  return lines.join("\r\n") + "\r\n";
}

/**
 * Generate a branded PDF Booking Invoice & Payment Receipt for an Event Center
 * booking (works for both platform and manual walk-in bookings).
 */
function generateVenueInvoicePDF({
  booking,
  invoiceNumber = null,
  venueName,
  venueAddress = "",
  opsRecord = {},
  summary = null,
  sessions = [],
}) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const chunks = [];
    doc.on("data", (c) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    const calc = summary || paymentSummary(booking, opsRecord || {});
    const currency = calc.currency || booking.totalPrice?.currency || "NGN";
    const fmt = (minorAmount) =>
      `${currency} ${(Number(minorAmount || 0) / 100).toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
    const pageWidth = doc.page.width - 100;
    const isPaidInFull = calc.balanceMinor === 0 && booking.status !== "CANCELLED";
    const docTitle = isPaidInFull ? "BOOKING RECEIPT" : "BOOKING INVOICE";

    const snap = booking?.venueSnapshot || null;
    const snapLoc = snap?.location || null;
    const snapshotAddress = snapLoc
      ? [
          snapLoc.addressString || snapLoc.street,
          snapLoc.city,
          snapLoc.state,
          snapLoc.country,
        ]
          .filter(Boolean)
          .join(", ")
      : "";
    const effectiveVenueName =
      snap?.venueName || venueName || booking.eventCenter?.venueName || "Event Center";
    const liveVenueName = venueName || booking.eventCenter?.venueName || "";
    const effectiveVenueAddress = snapshotAddress || venueAddress || "";

    // Header (Event Center is primary; Munasaba is shown as facilitating platform)
    doc.fontSize(20).font("Helvetica-Bold").fillColor("#111111").text(effectiveVenueName, 50, 50, { width: 255 });
    let leftHeaderY = doc.y + 3;
    if (snap?.venueName && liveVenueName && snap.venueName !== liveVenueName) {
      doc
        .fontSize(8.5)
        .font("Helvetica")
        .fillColor("#6B7280")
        .text(`Currently listed as ${liveVenueName}`, 50, leftHeaderY, { width: 255 });
      leftHeaderY = doc.y + 2;
    }
    if (effectiveVenueAddress) {
      doc.fontSize(9).font("Helvetica").fillColor("#4B5563").text(effectiveVenueAddress, 50, leftHeaderY, { width: 255 });
      leftHeaderY = doc.y + 3;
    }
    doc
      .fontSize(8)
      .font("Helvetica")
      .fillColor("#9CA3AF")
      .text("Facilitated via Munasaba", 50, leftHeaderY, { width: 255 });
    leftHeaderY = doc.y;

    doc
      .fontSize(15)
      .font("Helvetica-Bold")
      .fillColor("#111111")
      .text(docTitle, 320, 50, { width: 225, align: "right" });
    const resolvedInvoiceNo = invoiceNumber || booking.invoiceNumber || opsRecord?.invoiceNumber || null;
    doc
      .fontSize(9)
      .font("Helvetica")
      .fillColor("#4B5563")
      .text(
        resolvedInvoiceNo
          ? `Invoice #: ${resolvedInvoiceNo}  •  Ref: ${booking.ticketNumber || booking.bookingId || booking._id}`
          : `Ref: ${booking.ticketNumber || booking.bookingId || booking._id}`,
        280,
        72,
        {
          width: 265,
          align: "right",
        }
      );
    doc.text(`Issued: ${new Date().toISOString().slice(0, 10)}`, 320, 86, {
      width: 225,
      align: "right",
    });
    doc
      .font("Helvetica-Bold")
      .fillColor(booking.status === "CANCELLED" ? "#B91C1C" : isPaidInFull ? "#047857" : "#B45309")
      .text(
        `Status: ${booking.status || "ACTIVE"} • ${isPaidInFull ? "PAID IN FULL" : calc.balanceMinor > 0 ? "BALANCE DUE" : booking.paymentStatus || ""}`,
        320,
        100,
        { width: 225, align: "right" },
      );

    const headerDividerY = Math.max(leftHeaderY + 12, 122);
    doc.moveTo(50, headerDividerY).lineTo(50 + pageWidth, headerDividerY).strokeColor("#E5E7EB").lineWidth(1).stroke();

    // Bill To + Event Details
    const sectionHeaderY = headerDividerY + 16;
    const sectionBodyStartY = sectionHeaderY + 14;
    const guestName = booking.guestName || booking.guestDetails?.fullName || "Client";
    const guestEmail = booking.guestEmail || booking.guestDetails?.email || "";
    const guestPhone = booking.guestPhone || booking.guestDetails?.phoneNumber || "";

    doc.fontSize(8.5).font("Helvetica-Bold").fillColor("#6B7280").text("BILLED TO", 50, sectionHeaderY);
    doc.fontSize(11).font("Helvetica-Bold").fillColor("#111111").text(guestName, 50, sectionBodyStartY);
    let leftY = sectionBodyStartY + 16;
    if (guestEmail) {
      doc.fontSize(9).font("Helvetica").fillColor("#4B5563").text(guestEmail, 50, leftY);
      leftY += 14;
    }
    if (guestPhone) {
      doc.fontSize(9).font("Helvetica").fillColor("#4B5563").text(guestPhone, 50, leftY);
      leftY += 14;
    }

    doc.fontSize(8.5).font("Helvetica-Bold").fillColor("#6B7280").text("EVENT DETAILS", 310, sectionHeaderY);
    let rightY = sectionBodyStartY;
    const isManual =
      booking.bookingType === "MANUAL" || String(booking.bookingId || booking._id).startsWith("manual-");
    doc
      .fontSize(9.5)
      .font("Helvetica")
      .fillColor("#111111")
      .text(`Channel: ${isManual ? "Direct / Walk-In Booking" : "Online Booking (via Munasaba)"}`, 310, rightY);
    rightY += 14;
    if (opsRecord?.eventPurpose) {
      doc.text(`Purpose: ${opsRecord.eventPurpose}`, 310, rightY, { width: 235 });
      rightY += 14;
    }
    if (opsRecord?.guestCount) {
      doc.text(`Expected Guests: ${opsRecord.guestCount}`, 310, rightY);
      rightY += 14;
    }
    if (opsRecord?.paymentDueDate) {
      doc.text(`Payment Due Date: ${new Date(opsRecord.paymentDueDate).toISOString().slice(0, 10)}`, 310, rightY);
      rightY += 14;
    }
    if (snap?.capacity?.max != null) {
      doc.text(`Booked Capacity: Up to ${Number(snap.capacity.max).toLocaleString("en-US")} guests`, 310, rightY, { width: 235 });
      rightY += 14;
    }
    if (snap?.checkIn?.start || snap?.checkOut?.by) {
      const checkInLabel = snap.checkIn?.isFlexible
        ? "Flexible"
        : [snap.checkIn?.start, snap.checkIn?.end].filter(Boolean).join("–") || "-";
      const checkOutLabel = snap.checkOut?.by || "-";
      doc.text(`Check-In / Out: ${checkInLabel} / by ${checkOutLabel}`, 310, rightY, { width: 235 });
      rightY += 14;
    }

    let y = Math.max(leftY, rightY) + 18;

    // Reserved Schedule Table
    doc.fontSize(11).font("Helvetica-Bold").fillColor("#111111").text("Reserved Schedule", 50, y);
    y += 18;
    const scheduleList =
      sessions.length > 0
        ? sessions.map((s) => ({
            date: s.date,
            slot: s.allDay ? "All Day" : `${s.startTime || ""} - ${s.endTime || ""}`,
            attendance: s.status || "SCHEDULED",
          }))
        : (booking.dates || booking.selectedDates || []).map((d) => ({
            date: d?.date ? new Date(d.date).toISOString().slice(0, 10) : "-",
            slot: d?.startTime && d?.endTime ? `${d.startTime} - ${d.endTime}` : "All Day",
            attendance: "-",
          }));

    doc.rect(50, y, pageWidth, 20).fill("#F3F4F6");
    doc.fontSize(8.5).font("Helvetica-Bold").fillColor("#4B5563");
    doc.text("DATE", 58, y + 6, { width: 140 });
    doc.text("SESSION TIME", 210, y + 6, { width: 180 });
    doc.text("ATTENDANCE", 400, y + 6, { width: 135, align: "right" });
    y += 24;

    for (const s of scheduleList.slice(0, 20)) {
      if (y > 700) {
        doc.addPage();
        y = 50;
      }
      doc.fontSize(9).font("Helvetica").fillColor("#111111");
      doc.text(s.date, 58, y, { width: 140 });
      doc.text(s.slot, 210, y, { width: 180 });
      doc.text(s.attendance, 400, y, { width: 135, align: "right" });
      y += 18;
      doc.moveTo(50, y - 3).lineTo(50 + pageWidth, y - 3).strokeColor("#F3F4F6").lineWidth(0.5).stroke();
    }

    y += 14;

    // Financial Breakdown Box
    if (y > 600) {
      doc.addPage();
      y = 50;
    }
    doc.fontSize(11).font("Helvetica-Bold").fillColor("#111111").text("Financial Summary", 50, y);
    y += 18;

    const moneyRows = [
      ["Agreed Total Booking Price", fmt(calc.totalMinor)],
      ...(calc.platformFeeMinor > 0 ? [["Platform Service Fee", fmt(calc.platformFeeMinor)]] : []),
      ["Amount Paid to Date", fmt(calc.paidMinor)],
      ["Outstanding Balance Due", fmt(calc.balanceMinor), true],
      ...(calc.refundDueMinor > 0 ? [["Refund Due to Client", fmt(calc.refundDueMinor)]] : []),
      ...(calc.securityMinor > 0 ? [["Refundable Security Deposit Held", fmt(calc.securityMinor)]] : []),
    ];

    for (const [label, value, highlight] of moneyRows) {
      if (highlight) {
        doc.rect(50, y - 4, pageWidth, 24).fill("#F9FAFB");
      }
      doc
        .fontSize(highlight ? 10 : 9.5)
        .font(highlight ? "Helvetica-Bold" : "Helvetica")
        .fillColor("#111111")
        .text(label, 58, y + 2, { width: 320 });
      doc
        .fontSize(highlight ? 10 : 9.5)
        .font("Helvetica-Bold")
        .fillColor(highlight && calc.balanceMinor > 0 ? "#B45309" : "#111111")
        .text(value, 380, y + 2, { width: pageWidth - 338, align: "right" });
      y += 23;
    }

    // Payment Ledger History
    const payments = [];
    if (calc.openingPaidMinor > 0) {
      payments.push({
        date: booking.createdAt ? new Date(booking.createdAt).toISOString().slice(0, 10) : "-",
        kind: isManual ? "OPENING DEPOSIT" : "PLATFORM PAYMENT",
        method: isManual ? "DIRECT" : "PAYSTACK",
        reference: booking.paymentReference || String(booking.bookingId || booking._id).slice(-8),
        amountMinor: calc.openingPaidMinor,
      });
    }
    for (const p of opsRecord?.payments || []) {
      payments.push({
        date: p.at ? new Date(p.at).toISOString().slice(0, 10) : "-",
        kind: p.kind,
        method: p.method || "DIRECT",
        reference: p.reference || p.id,
        amountMinor: p.kind === "REFUND" || p.kind === "SECURITY_RETURN" ? -(p.amountMinor || 0) : p.amountMinor || 0,
      });
    }

    if (payments.length > 0) {
      y += 14;
      if (y > 640) {
        doc.addPage();
        y = 50;
      }
      doc.fontSize(11).font("Helvetica-Bold").fillColor("#111111").text("Payment & Deposit History", 50, y);
      y += 18;
      doc.rect(50, y, pageWidth, 20).fill("#F3F4F6");
      doc.fontSize(8).font("Helvetica-Bold").fillColor("#4B5563");
      doc.text("DATE", 58, y + 6, { width: 70 });
      doc.text("TYPE", 132, y + 6, { width: 115 });
      doc.text("METHOD", 252, y + 6, { width: 85 });
      doc.text("REFERENCE", 340, y + 6, { width: 95 });
      doc.text("AMOUNT", 440, y + 6, { width: pageWidth - 398, align: "right" });
      y += 24;

      for (const p of payments) {
        if (y > 730) {
          doc.addPage();
          y = 50;
        }
        const sign = p.amountMinor < 0 ? "-" : "";
        doc.fontSize(8.5).font("Helvetica").fillColor("#111111");
        doc.text(p.date, 58, y, { width: 70 });
        doc.text(String(p.kind || "").replace(/_/g, " "), 132, y, { width: 115 });
        doc.text(String(p.method || ""), 252, y, { width: 85 });
        doc.text(String(p.reference || "").slice(0, 16), 340, y, { width: 95 });
        doc.font("Helvetica-Bold").text(`${sign}${fmt(Math.abs(p.amountMinor))}`, 440, y, {
          width: pageWidth - 398,
          align: "right",
        });
        y += 16;
      }
    }

    // Footer (private notes are intentionally excluded from client-facing invoice!)
    const footerY = Math.min(Math.max(y + 24, 730), doc.page.height - 60);
    doc
      .fontSize(8)
      .font("Helvetica")
      .fillColor("#6B7280")
      .text(
        `Facilitated via Munasaba • Official Venue Booking Statement. Contact ${effectiveVenueName} for scheduling or refund inquiries.`,
        50,
        footerY,
        { width: pageWidth, align: "center" },
      );

    doc.end();
  });
}

module.exports = {
  formatBookingDatesSummary,
  formatVenueBookingsCsv,
  generateVenueInvoicePDF,
};
