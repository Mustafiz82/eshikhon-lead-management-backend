import mongoose from "mongoose";
import Lead from "../models/lead.js";
import CommissionSnapshot from "../models/commissionSnapshot.js";
import User from "../models/user.js";
import "dotenv/config";

const MONGO_URI = process.env.MONGODB_URI;
const TARGET_MONTH = "2026-09"; // September 2026

const toMonthUTC = (d) =>
  d && !isNaN(new Date(d)) ? new Date(d).toISOString().slice(0, 7) : null;

const toMonthBD = (d) => {
  if (!d || isNaN(new Date(d))) return null;
  const bd = new Date(new Date(d).getTime() + 6 * 60 * 60 * 1000);
  return bd.toISOString().slice(0, 7);
};

async function diagnose() {
  await mongoose.connect(MONGO_URI);

  // 1. Find Fabiha Afifa's exact email
  const agent = await User.findOne({ name: /fabiha/i }).lean();
  if (!agent) throw new Error("Fabiha not found in users");
  console.log("Agent:", agent.name, "| Email:", agent.email);

  // 2. Check her snapshots (Sept & Dec)
  const snaps = await CommissionSnapshot.find({
    agentEmail: agent.email.toLowerCase(),
    monthKey: { $in: ["2026-09", "2026-10", "2026-11", "2026-12"] },
  })
    .sort({ monthKey: 1 })
    .lean();
  console.log("\n=== SNAPSHOTS ===");
  console.table(
    snaps.map((s) => ({
      monthKey: s.monthKey,
      totalSales: s.totalSales,
      commissionDue: s.commissionDue,
      locked: s.locked,
      calcVersion: s.calcVersion,
      updatedAt: s.updatedAt,
    }))
  );

  // 3. Load all leads assigned to her (case-insensitive to catch casing bugs)
  const leads = await Lead.find({
    assignTo: new RegExp(`^${agent.email}$`, "i"),
  })
    .select({
      _id: 1,
      name: 1,
      phone: 1,
      assignTo: 1,
      leadStatus: 1,
      enrolledAt: 1,
      totalPaid: 1,
      refundAmount: 1,
      history: 1,
      courses: 1,
      updatedAt: 1,
      lastModifiedBy: 1,
    })
    .lean();

  let septCourseCount = 0;
  let septCourseTotal = 0;
  let septTopOnlyTotal = 0;
  const issues = [];

  for (const l of leads) {
    const statusLower = (l.leadStatus || "").toLowerCase();
    const isExcluded = ["enrolled with other number", "on hold"].includes(statusLower);

    const courseHist = (l.courses || []).flatMap((c) =>
      (c.history || []).map((h) => ({ ...h, courseName: c.courseName }))
    );
    const topHist = l.history || [];

    const septCourse = courseHist.filter((h) => toMonthUTC(h.date) === TARGET_MONTH);
    const septCourseBD = courseHist.filter((h) => toMonthBD(h.date) === TARGET_MONTH);
    const septTop = topHist.filter((h) => toMonthUTC(h.date) === TARGET_MONTH);
    const decCourse = courseHist.filter((h) => toMonthUTC(h.date) === "2026-12");

    const sum = (arr) => arr.reduce((s, h) => s + (Number(h.paidAmount) || 0), 0);
    const cSum = sum(septCourse);
    const tSum = sum(septTop);
    const enrolledInSept = toMonthUTC(l.enrolledAt) === TARGET_MONTH;

    if (cSum > 0 && !isExcluded) {
      septCourseCount++;
      septCourseTotal += cSum;
    }

    const flags = [];

    // Casing mismatch on assignTo
    if (l.assignTo !== agent.email) flags.push(`ASSIGN_TO_CASE(${l.assignTo})`);

    // Payment in top-level history[] missing from courses[].history[]
    if (tSum > 0 && cSum !== tSum) {
      flags.push(`TOP_VS_COURSE_MISMATCH(top=${tSum}, course=${cSum})`);
      if (cSum === 0 && !isExcluded) septTopOnlyTotal += tSum;
    }

    // Enrolled in Sept, but ZERO in courses[].history[] for Sept
    if (enrolledInSept && cSum === 0) {
      flags.push(`ENROLLED_SEPT_NO_COURSE_HIST(paid=${l.totalPaid}, topSept=${tSum})`);
    }

    // Excluded by status filter despite having Sept payment
    if (isExcluded && (cSum > 0 || tSum > 0 || enrolledInSept)) {
      flags.push(`EXCLUDED_STATUS("${l.leadStatus}", cSept=${cSum}, tSept=${tSum})`);
    }

    // UTC vs BD month mismatch
    if (sum(septCourseBD) !== cSum) {
      flags.push(`TIMEZONE_SHIFT(bd=${sum(septCourseBD)}, utc=${cSum})`);
    }

    // Sept lead with Dec 2026 payment entries (dup/overwrite check)
    if ((enrolledInSept || cSum > 0) && decCourse.length > 0) {
      flags.push(`SEPT_LEAD_WITH_DEC_PAYMENTS(count=${decCourse.length}, sum=${sum(decCourse)})`);
    }

    // Recently updated (last 5 days) with Sept involvement
    const recentEdit = l.updatedAt && new Date(l.updatedAt) >= new Date("2026-12-19T00:00:00Z");
    if (recentEdit && (enrolledInSept || cSum > 0 || tSum > 0)) {
      flags.push(`RECENT_EDIT(${new Date(l.updatedAt).toISOString().slice(0, 10)})`);
    }

    // Refunded in Sept
    if (enrolledInSept && l.refundAmount > 0) {
      flags.push(`REFUND(${l.refundAmount})`);
    }

    // Duplicate payments in courses[].history
    const decDates = decCourse.map((h) => `${new Date(h.date).toISOString().slice(0, 10)}:${h.paidAmount}`);
    if (decCourse.length > 1 && new Set(decDates).size < decCourse.length) {
      flags.push(`DUP_DEC_COURSE_HISTORY(${decDates.join(", ")})`);
    }

    if (flags.length > 0) {
      issues.push({
        leadId: String(l._id),
        status: l.leadStatus,
        enrolledAt: l.enrolledAt ? new Date(l.enrolledAt).toISOString().slice(0, 10) : "",
        totalPaid: l.totalPaid || 0,
        cSept: cSum,
        tSept: tSum,
        decPaySum: sum(decCourse),
        flags: flags.join(" | "),
      });
    }
  }

  console.log(`\n=== SUMMARY (${TARGET_MONTH}) ===`);
  console.log(`Counted leads (courses[].history, UTC, not excluded): ${septCourseCount}`);
  console.log(`Total sales (courses[].history, UTC, not excluded)  : ${septCourseTotal}`);
  console.log(`Missing top-level-only Sept payments                : ${septTopOnlyTotal}`);

  console.log(`\n=== FLAGGED LEADS (${issues.length}) ===`);
  console.table(issues);

  await mongoose.disconnect();
}

diagnose().catch((err) => {
  console.error(err);
  process.exit(1);
});