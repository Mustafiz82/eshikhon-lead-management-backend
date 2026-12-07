import mongoose from "mongoose";
import lead from "../models/lead.js";
import course from "../models/course.js";
import user from "../models/user.js";
import axios from "axios";
import { CallLog } from "../models/callLogs.js";

// ---------- Helpers (keep these directly above createLead) ----------
const getCourseNames = (l) => {
  if (Array.isArray(l.courses) && l.courses.length > 0) {
    return l.courses.map((c) => c.courseName?.trim()).filter(Boolean);
  }
  if (l.interstedCourse) {
    return [l.interstedCourse.trim()];
  }
  return ["not provided"];
};

const getDbStoredCourses = (doc) => {
  const names = [];
  if (Array.isArray(doc.courses)) {
    doc.courses.forEach((c) => {
      const name = c?.courseName?.trim();
      if (name) names.push(name);
    });
  }
  if (doc.interstedCourse) {
    const name = String(doc.interstedCourse).trim();
    if (name) names.push(name);
  }
  return names;
};

const normalizePhone = (raw) => {
  let d = String(raw || "")
    .replace(/\D/g, "")
    .replace(/^00/, "");
  if (!d) return "";
  const isBD =
    d.startsWith("880") ||
    (d.length === 11 && d.startsWith("01")) ||
    (d.length === 10 && d.startsWith("1"));
  if (isBD) return "880" + d.slice(-10);
  return d.replace(/^0+/, "");
};

const phoneRegex = (norm) => {
  if (!norm) return null;
  const isBD = norm.startsWith("880") && norm.length === 13;
  const core = isBD ? norm.slice(3) : norm;
  const body = core.split("").join("\\D*");
  const prefix = isBD ? "^\\D*(?:(?:00)?880\\D*)?0?\\D*" : "^[\\D0]*";
  return new RegExp(prefix + body + "\\D*$");
};

const contactKeys = (l) => {
  const keys = [];
  const phone = normalizePhone(l.phone);
  const fb = String(l.fblink || "").trim();
  if (phone) keys.push(`phone__${phone}`);
  if (fb) keys.push(`fb__${fb}`);
  return keys;
};

const findContactConflict = (l, contactMap) => {
  const incomingCourses = getCourseNames(l);
  const isNewCounselling = incomingCourses.includes("Counselling");
  const keys = contactKeys(l);

  for (const k of keys) {
    const list = contactMap.get(k) || [];
    for (const existingCourses of list) {
      if (isNewCounselling) {
        return "This contact already exists, so a Counselling lead will be duplicated";
      }
      if (existingCourses.includes("Counselling")) {
        return "This lead has course set to Counselling, so this lead will be duplicated";
      }
      const overlap = incomingCourses.filter((c) =>
        existingCourses.includes(c),
      );
      if (overlap.length > 0) {
        return `This contact already exists with the same course (${overlap.join(", ")})`;
      }
    }
  }

  return null;
};
// Compare incoming course list against ONE existing course list.
// Returns a reason string if it is a duplicate, otherwise null.
const getConflictReason = (incomingCourses, existingCourses) => {
  // 1) Existing lead is marked as counselling -> block ANY course
  if (existingCourses.some(isCounsellingName)) {
    return "This lead has course set to Counselling, so this lead will be duplicated";
  }

  // 2) Incoming lead is counselling but this contact already has some course
  if (incomingCourses.some(isCounsellingName)) {
    return `This contact already exists with course (${existingCourses.join(", ")}), so a Counselling lead will be duplicated`;
  }

  // 3) Existing lead has no course specified -> block
  if (existingCourses.some(isNotProvidedName)) {
    return "This contact already exists with no course specified, so this lead will be duplicated";
  }

  // 4) Incoming lead has no course specified but contact already exists -> block
  if (incomingCourses.some(isNotProvidedName)) {
    return `This contact already exists with course (${existingCourses.join(", ")}), so a lead with no course will be duplicated`;
  }

  // 5) Same specific course
  const overlap = incomingCourses.filter((c) => existingCourses.includes(c));
  if (overlap.length > 0) {
    return `This contact already exists with the same course (${overlap.join(", ")})`;
  }

  return null;
};

const escapeRegex = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const buildSearchOr = (rawSearch) => {
  const trimmed = String(rawSearch || "").trim();
  if (!trimmed) return null;

  const escapedSearch = escapeRegex(trimmed);

  const orConditions = [
    { name: { $regex: escapedSearch, $options: "i" } },
    { email: { $regex: escapedSearch, $options: "i" } },
    { phone: { $regex: escapedSearch, $options: "i" } },
    {
      $expr: {
        $regexMatch: {
          input: { $toString: { $ifNull: ["$orderNumber", ""] } },
          regex: escapedSearch,
          options: "i",
        },
      },
    },
    {
      $expr: {
        $regexMatch: {
          input: { $toString: "$_id" },
          regex: escapedSearch,
          options: "i",
        },
      },
    },
  ];

  // If the search looks like a phone number, allow arbitrary spaces/dashes/non-digits (\D*)
  const isPhoneLike = /^[\d\s+\-().]+$/.test(trimmed);
  if (isPhoneLike) {
    let digitsOnly = trimmed
      .replace(/\D/g, "")
      .replace(/^00/, "")
      .replace(/^880/, "")
      .replace(/^0+/, "");

    if (digitsOnly.length > 0) {
      const spacedPhoneRegex = digitsOnly.split("").join("\\D*");
      orConditions.push({
        phone: { $regex: spacedPhoneRegex, $options: "i" },
      });
    }
  }

  return orConditions;
};

// Check an incoming lead against a Map(contactKey -> array of course arrays)
// const findContactConflict = (l, contactMap) => {
//   const incomingCourses = getCourseNames(l);
//   const keys = contactKeys(l);

//   // Counselling reason has the highest priority, so check all matches and prefer it
//   let firstReason = null;

//   for (const k of keys) {
//     const list = contactMap.get(k) || [];
//     for (const existingCourses of list) {
//       const reason = getConflictReason(incomingCourses, existingCourses);
//       if (reason) {
//         if (existingCourses.some(isCounsellingName)) {
//           return reason;
//         }
//         if (!firstReason) firstReason = reason;
//       }
//     }
//   }

//   return firstReason;
// };

// ---------- Controller ----------

export const createLead = async (req, res) => {
  try {
    let leads = Array.isArray(req.body) ? req.body : [req.body];

    if (leads.length === 0) {
      return res.status(400).json({ error: "No leads provided" });
    }

    // Keep the raw phone / fblink values (needed to find old, un-normalized DB records)
    const rawPhones = leads.map((l) => String(l.phone || "").trim());
    const rawFbs = leads.map((l) => String(l.fblink || "").trim());

    // Step 1 — Normalize phone, fblink and orderNumber
    leads = leads.map((l) => ({
      ...l,
      phone: String(l.phone || "").trim(),
      fblink: String(l.fblink || "").trim(),
      orderNumber: l.orderNumber ? Number(l.orderNumber) : null,
    }));

    const duplicatesInPayloadWithReason = [];
    const duplicatesInDBWithReason = [];
    const uniqueIncoming = [];

    // Step 2 — Remove duplicates inside the SAME upload payload
    const seenContacts = new Map(); // contactKey -> array of course arrays
    const seenOrderNumbers = new Set();

    for (const l of leads) {
      const courses = getCourseNames(l);
      const keys = contactKeys(l);

      let reason = null;

      if (l.orderNumber) {
        if (seenOrderNumbers.has(l.orderNumber)) {
          reason = `Duplicate order number (${l.orderNumber}) in upload payload`;
        }
      } else {
        const contactReason = findContactConflict(l, seenContacts);
        if (contactReason) {
          reason = `Duplicate in upload payload: ${contactReason}`;
        }
      }

      // if (!reason) {
      //   const contactReason = findContactConflict(l, seenContacts);
      //   if (contactReason) {
      //     reason = `Duplicate in upload payload: ${contactReason}`;
      //   }
      // }

      if (reason) {
        duplicatesInPayloadWithReason.push({ lead: l, reason });
        continue;
      }

      if (l.orderNumber) {
        seenOrderNumbers.add(l.orderNumber);
      }

      keys.forEach((k) => {
        if (!seenContacts.has(k)) {
          seenContacts.set(k, []);
        }
        seenContacts.get(k).push(courses);
      });

      uniqueIncoming.push(l);
    }

    // Step 3 — Find which unique candidates ALREADY exist in DB
    const existingContacts = new Map(); // contactKey -> array of course arrays
    const existingOrderNumbers = new Set();

    // if (uniqueIncoming.length > 0) {
    //   // Build the list of values to search in the DB (normalized + common stored formats + raw)
    //   const phoneSearch = new Set();
    //   const fbSearch = new Set();

    //   leads.forEach((l, idx) => {
    //     phoneVariants(rawPhones[idx], l.phone).forEach((v) =>
    //       phoneSearch.add(v),
    //     );
    //     fbVariants(rawFbs[idx], l.fblink).forEach((v) => fbSearch.add(v));
    //   });

    //   const orders = [
    //     ...new Set(uniqueIncoming.map((l) => l.orderNumber).filter(Boolean)),
    //   ];

    //   const orConditions = [];
    //   if (phoneSearch.size > 0) {
    //     orConditions.push({ phone: { $in: [...phoneSearch] } });
    //   }
    //   if (fbSearch.size > 0) {
    //     orConditions.push({ fblink: { $in: [...fbSearch] } });
    //   }
    //   if (orders.length > 0) {
    //     orConditions.push({ orderNumber: { $in: orders } });
    //   }

    //   if (orConditions.length > 0) {
    //     const existing = await lead
    //       .find(
    //         { $or: orConditions },
    //         {
    //           phone: 1,
    //           fblink: 1,
    //           interstedCourse: 1,
    //           courses: 1,
    //           orderNumber: 1,
    //         },
    //       )
    //       .lean();

    //     existing.forEach((e) => {
    //       if (e.orderNumber) {
    //         existingOrderNumbers.add(Number(e.orderNumber));
    //       }

    //       const courses = getCourseNames(e);
    //       contactKeys(e).forEach((k) => {
    //         if (!existingContacts.has(k)) {
    //           existingContacts.set(k, []);
    //         }
    //         existingContacts.get(k).push(courses);
    //       });
    //     });
    //   }
    // }

    // Step 4 — Separate New Leads from DB Duplicates

    if (uniqueIncoming.length > 0) {
      const orders = [
        ...new Set(uniqueIncoming.map((l) => l.orderNumber).filter(Boolean)),
      ];

      const phoneRegexMap = new Map();
      const fbSet = new Set();

      uniqueIncoming.forEach((l) => {
        if (l.orderNumber) return; // orderNumber leads don't check phone/fb
        const normP = normalizePhone(l.phone);
        const rx = phoneRegex(normP);
        if (rx && !phoneRegexMap.has(normP)) {
          phoneRegexMap.set(normP, rx);
        }
        if (l.fblink) fbSet.add(l.fblink);
      });

      const projection = {
        phone: 1,
        fblink: 1,
        interstedCourse: 1,
        courses: 1,
        orderNumber: 1,
      };

      const queries = [];
      if (orders.length > 0) {
        queries.push(
          lead.find({ orderNumber: { $in: orders } }, projection).lean(),
        );
      }
      if (fbSet.size > 0) {
        queries.push(
          lead.find({ fblink: { $in: [...fbSet] } }, projection).lean(),
        );
      }

      const phoneConditions = [...phoneRegexMap.values()].map((rx) => ({
        phone: rx,
      }));
      for (let i = 0; i < phoneConditions.length; i += 200) {
        queries.push(
          lead
            .find({ $or: phoneConditions.slice(i, i + 200) }, projection)
            .lean(),
        );
      }

      if (queries.length > 0) {
        const results = await Promise.all(queries);
        const seenIds = new Set();

        results.flat().forEach((e) => {
          if (seenIds.has(String(e._id))) return;
          seenIds.add(String(e._id));

          if (e.orderNumber) {
            existingOrderNumbers.add(Number(e.orderNumber));
          }

          const courses = getDbStoredCourses(e);
          contactKeys(e).forEach((k) => {
            if (!existingContacts.has(k)) {
              existingContacts.set(k, []);
            }
            existingContacts.get(k).push(courses);
          });
        });
      }
    }

    const newLeads = [];

    // for (const l of uniqueIncoming) {
    //   let reason = null;

    //   // Counselling / contact check first (so the counselling message is shown)
    //   const contactReason = findContactConflict(l, existingContacts);
    //   if (contactReason) {
    //     reason = contactReason;
    //   } else if (l.orderNumber && existingOrderNumbers.has(l.orderNumber)) {
    //     reason = `Order number (${l.orderNumber}) already exists in database`;
    //   }

    //   if (reason) {
    //     duplicatesInDBWithReason.push({ lead: l, reason });
    //   } else {
    //     newLeads.push(l);
    //   }
    // }
    for (const l of uniqueIncoming) {
      let reason = null;

      if (l.orderNumber) {
        if (existingOrderNumbers.has(l.orderNumber)) {
          reason = `Order number (${l.orderNumber}) already exists in database`;
        }
      } else {
        reason = findContactConflict(l, existingContacts);
      }

      if (reason) {
        duplicatesInDBWithReason.push({ lead: l, reason });
      } else {
        newLeads.push(l);
      }
    }
    // Step 5 — Insert unique leads
    let inserted = [];
    const failedInsertions = [];

    if (newLeads.length > 0) {
      try {
        inserted = await lead.insertMany(newLeads, { ordered: false });
      } catch (insertError) {
        if (insertError.insertedDocs) {
          inserted = insertError.insertedDocs;
        }

        if (insertError.writeErrors && Array.isArray(insertError.writeErrors)) {
          insertError.writeErrors.forEach((we) => {
            const failedLead = newLeads[we.index];
            if (failedLead) {
              failedInsertions.push({
                phone: failedLead.phone || "N/A",
                reason: `DB Error: ${we.errmsg || insertError.message}`,
                data: failedLead,
              });
            }
          });
        } else {
          const insertedPhoneSet = new Set(
            inserted.map((i) => String(i.phone)),
          );
          newLeads.forEach((l) => {
            if (!insertedPhoneSet.has(String(l.phone))) {
              failedInsertions.push({
                phone: l.phone || "N/A",
                reason: insertError.message || "Insertion failed",
                data: l,
              });
            }
          });
        }
      }
    }

    // Step 6 — Consolidate logs
    const duplicatesInPayload = duplicatesInPayloadWithReason.map(
      (d) => d.lead,
    );
    const duplicatesInDB = duplicatesInDBWithReason.map((d) => d.lead);

    const notInsertedLeads = [
      ...duplicatesInPayloadWithReason.map((d) => ({
        phone: d.lead.phone || "N/A",
        reason: d.reason,
        data: d.lead,
      })),
      ...duplicatesInDBWithReason.map((d) => ({
        phone: d.lead.phone || "N/A",
        reason: d.reason,
        data: d.lead,
      })),
      ...failedInsertions,
    ];

    const totalSkipped = notInsertedLeads.length;

    return res.status(201).json({
      ok: inserted.length > 0,
      message: `${inserted.length} new leads added, ${totalSkipped} skipped/failed.`,
      insertedCount: inserted.length,
      skippedCount: totalSkipped,
      notInsertedLeads,
      insertedLeads: inserted,
      duplicatesInPayload,
      duplicatesInDB,
      failedInsertions,
    });
  } catch (error) {
    console.error("createLead error:", error);
    return res.status(500).json({ error: error.message });
  }
};
export const createLeadOld = async (req, res) => {
  try {
    let leads = Array.isArray(req.body) ? req.body : [req.body];

    // Helper to extract course names
    const getCourseNames = (l) => {
      if (Array.isArray(l.courses) && l.courses.length > 0) {
        return l.courses.map((c) => c.courseName?.trim()).filter(Boolean);
      }
      if (l.interstedCourse) {
        return [l.interstedCourse.trim()];
      }
      return ["not provided"];
    };

    // Step 1️⃣ — Normalize phone and orderNumber
    leads = leads.map((l) => ({
      ...l,
      phone: String(l.phone || "").trim(),
      fblink: String(l.fblink || "").trim(),
      orderNumber: l.orderNumber ? Number(l.orderNumber) : null,
    }));

    if (leads.length === 0) {
      return res.status(400).json({ error: "No leads provided" });
    }

    const duplicatesInPayload = [];
    const duplicatesInDB = [];
    const uniqueIncoming = [];

    // Step 2️⃣ — Remove duplicates inside the SAME upload payload
    const seenPairs = new Set();
    const seenOrderNumbers = new Set(); // Track seen order numbers in payload

    for (const l of leads) {
      const courseNames = getCourseNames(l);
      let isPayloadDuplicate = false;

      // Check Phone + Course pair
      for (const name of courseNames) {
        const key = `${l.phone}__${name.toLowerCase()}`;
        if (seenPairs.has(key)) {
          isPayloadDuplicate = true;
          break;
        }
      }

      // Check Order Number uniqueness in payload
      if (l.orderNumber && seenOrderNumbers.has(l.orderNumber)) {
        isPayloadDuplicate = true;
      }

      if (isPayloadDuplicate) {
        duplicatesInPayload.push(l);
      } else {
        for (const name of courseNames) {
          seenPairs.add(`${l.phone}__${name.toLowerCase()}`);
        }
        if (l.orderNumber) {
          seenOrderNumbers.add(l.orderNumber);
        }
        uniqueIncoming.push(l);
      }
    }

    // Step 3️⃣ — Find which unique candidates ALREADY exist in DB
    let existingPairs = new Set();
    let existingOrderNumbers = new Set(); // Track existing order numbers in DB

    if (uniqueIncoming.length > 0) {
      const incomingOrderNumbers = uniqueIncoming
        .map((l) => l.orderNumber)
        .filter(Boolean);

      // Conditions for Phone + Course matching
      const dbConditions = uniqueIncoming.map((l) => {
        const courseNames = getCourseNames(l);
        return {
          phone: l.phone,
          $or: [
            { "courses.courseName": { $in: courseNames } },
            { interstedCourse: { $in: courseNames } },
          ],
        };
      });

      // Combined query: check Phone+Course OR OrderNumber
      const mongoQuery = [...dbConditions];
      if (incomingOrderNumbers.length > 0) {
        mongoQuery.push({ orderNumber: { $in: incomingOrderNumbers } });
      }

      const existing = await lead
        .find(
          { $or: mongoQuery },
          { phone: 1, interstedCourse: 1, courses: 1, orderNumber: 1 },
        )
        .lean();

      existing.forEach((e) => {
        // Collect DB order numbers
        if (e.orderNumber) {
          existingOrderNumbers.add(Number(e.orderNumber));
        }

        // Collect DB Phone + Course pairs
        if (e.interstedCourse) {
          existingPairs.add(
            `${e.phone}__${e.interstedCourse.trim().toLowerCase()}`,
          );
        }
        if (Array.isArray(e.courses)) {
          e.courses.forEach((c) => {
            if (c.courseName) {
              existingPairs.add(
                `${e.phone}__${c.courseName.trim().toLowerCase()}`,
              );
            }
          });
        }
      });
    }

    // Step 4️⃣ — Separate New Leads from DB Duplicates
    const newLeads = [];

    for (const l of uniqueIncoming) {
      const courseNames = getCourseNames(l);

      const isCourseDuplicate = courseNames.some((name) =>
        existingPairs.has(`${l.phone}__${name.toLowerCase()}`),
      );

      // Check if order number already exists in DB
      const isOrderDuplicate = Boolean(
        l.orderNumber && existingOrderNumbers.has(l.orderNumber),
      );

      if (isCourseDuplicate || isOrderDuplicate) {
        duplicatesInDB.push(l);
      } else {
        newLeads.push(l);
      }
    }

    // Step 5️⃣ — Insert unique leads (using { ordered: false } to continue on errors)
    let inserted = [];
    const failedInsertions = [];

    if (newLeads.length > 0) {
      try {
        inserted = await lead.insertMany(newLeads, { ordered: false });
      } catch (insertError) {
        // Collect docs successfully inserted despite errors
        if (insertError.insertedDocs) {
          inserted = insertError.insertedDocs;
        }

        // Collect write/validation errors
        if (insertError.writeErrors && Array.isArray(insertError.writeErrors)) {
          insertError.writeErrors.forEach((we) => {
            const failedLead = newLeads[we.index];
            if (failedLead) {
              failedInsertions.push({
                phone: failedLead.phone || "N/A",
                reason: `DB Error: ${we.errmsg || insertError.message}`,
                data: failedLead,
              });
            }
          });
        } else {
          // Generic fallback for uninserted leads
          const insertedPhoneSet = new Set(
            inserted.map((i) => String(i.phone)),
          );
          newLeads.forEach((l) => {
            if (!insertedPhoneSet.has(String(l.phone))) {
              failedInsertions.push({
                phone: l.phone || "N/A",
                reason: insertError.message || "Insertion failed",
                data: l,
              });
            }
          });
        }
      }
    }

    // Step 6️⃣ — Consolidate ALL non-inserted leads into a detailed log array
    const notInsertedLeads = [
      ...duplicatesInPayload.map((l) => ({
        phone: l.phone || "N/A",
        reason: "Duplicate in upload payload",
        data: l,
      })),
      ...duplicatesInDB.map((l) => ({
        phone: l.phone || "N/A",
        reason: "Already exists in database (Phone+Course or Order Number)",
        data: l,
      })),
      ...failedInsertions,
    ];

    const totalSkipped = notInsertedLeads.length;

    // Step 7️⃣ — Return response with full logs
    return res.status(201).json({
      ok: inserted.length > 0,
      message: `${inserted.length} new leads added, ${totalSkipped} skipped/failed.`,
      insertedCount: inserted.length,
      skippedCount: totalSkipped,
      notInsertedLeads, // 👈 Detailed logs of ALL non-inserted leads with phone & data
      insertedLeads: inserted, // 👈 Array of successfully inserted lead documents
      duplicatesInPayload,
      duplicatesInDB,
      failedInsertions,
    });
  } catch (error) {
    console.error("createLead error:", error);
    res.status(500).json({ error: error.message });
  }
};

export const createSingleLead = async (req, res) => {
  try {
    const rawLead = req.body;

    if (!rawLead || Object.keys(rawLead).length === 0) {
      return res.status(400).json({ error: "No lead data provided" });
    }

    // Helper to extract course names
    const getCourseNames = (l) => {
      if (Array.isArray(l.courses) && l.courses.length > 0) {
        return l.courses.map((c) => c.courseName?.trim()).filter(Boolean);
      }
      if (l.interstedCourse) {
        return [l.interstedCourse.trim()];
      }
      return ["not provided"];
    };

    const normalizePhone = (raw) => {
      let d = String(raw || "")
        .replace(/\D/g, "")
        .replace(/^00/, "");
      if (!d) return "";
      const isBD =
        d.startsWith("880") ||
        (d.length === 11 && d.startsWith("01")) ||
        (d.length === 10 && d.startsWith("1"));
      if (isBD) return "880" + d.slice(-10);
      return d.replace(/^0+/, "");
    };

    const phoneRegex = (norm) => {
      if (!norm) return null;
      const isBD = norm.startsWith("880") && norm.length === 13;
      const core = isBD ? norm.slice(3) : norm;
      const body = core.split("").join("\\D*"); // allow spaces/dashes between digits
      const prefix = isBD ? "^\\D*(?:(?:00)?880\\D*)?0?\\D*" : "^[\\D0]*"; // optional + / 00
      return new RegExp(prefix + body + "\\D*$");
    };

    // Step 1️⃣ — Normalize payload
    const normalizedLead = {
      ...rawLead,
      phone: String(rawLead.phone || "").trim(),
      fblink: String(rawLead.fblink || "").trim(),
      orderNumber: rawLead.orderNumber ? Number(rawLead.orderNumber) : null,
    };

    // Step 2️⃣ — Build the duplicate query
    let duplicateQuery = null;

    if (normalizedLead.orderNumber) {
      // Check 1: If order number exists, only check by order number
      duplicateQuery = { orderNumber: normalizedLead.orderNumber };
    } else {
      // Check 2: Fallback to Phone/FB + Course match
      const courseNames = getCourseNames(normalizedLead);

      const isNewCounselling = courseNames.includes("Counselling");

      const courseCondition = isNewCounselling
        ? [{ _id: { $exists: true } }] // new lead is Counselling → match any existing course
        : [
            { "courses.courseName": { $in: courseNames } },
            { interstedCourse: { $in: courseNames } },
            // existing lead is Counselling → any new course is a duplicate
            { "courses.courseName": "Counselling" },
            { interstedCourse: "Counselling" },
          ];

      const matchConditions = [];

      // if (normalizedLead.phone) {
      //   matchConditions.push({
      //     phone: normalizedLead.phone,
      //     $or: courseCondition,
      //   });
      // }

      const phoneRx = phoneRegex(normalizePhone(normalizedLead.phone));

      if (phoneRx) {
        matchConditions.push({
          phone: phoneRx,
          $or: courseCondition,
        });
      }

      if (normalizedLead.fblink) {
        matchConditions.push({
          fblink: normalizedLead.fblink,
          $or: courseCondition,
        });
      }

      if (matchConditions.length > 0) {
        duplicateQuery = { $or: matchConditions };
      }
    }

    // Step 3️⃣ — Check if duplicate exists in the Database
    if (duplicateQuery) {
      const existingLead = await lead.findOne(duplicateQuery).lean();

      if (existingLead) {
        const ownerEmail =
          existingLead.assignTo && existingLead.assignTo !== "N/A"
            ? existingLead.assignTo
            : existingLead.createdBy; // not assigned yet → show creator

        const userDetails = await user
          .findOne({ email: ownerEmail })
          .select("name")
          .lean();
        const agentName = userDetails?.name || ownerEmail || "Unknown";

        const leadId = existingLead.uniqueID || existingLead._id;

        const message = normalizedLead.orderNumber
          ? `Order number ${normalizedLead.orderNumber} already exists. This lead is already taken by ${agentName}. Lead ID: ${leadId}`
          : `This lead is already taken by ${agentName}. Lead ID: ${leadId}`;

        return res.status(409).json({
          success: false,
          error: message,
          agentName,
          leadId,
          existingLead,
        });
      }
    }

    // Step 4️⃣ — Insert the unique lead
    const result = await lead.insertOne(normalizedLead);

    return res.status(201).json({
      success: true,
      message: "Lead created successfully",
      data: result,
    });
  } catch (error) {
    console.error("createSingleLead error:", error);
    return res.status(500).json({ error: error.message });
  }
};

// ---------- Similarity Helpers ----------

// Strip BD "880" prefix so missing/extra digits on "01..." numbers
// still compare at true edit distance (e.g. "0171234567" vs "01712345678" = distance 1)
const toComparableDigits = (raw) => {
  const norm = normalizePhone(raw);
  if (!norm) return "";
  if (norm.startsWith("880") && norm.length === 13) {
    return norm.slice(3); // 10-digit BD core: 1XXXXXXXXX
  }
  const digits = String(raw || "")
    .replace(/\D/g, "")
    .replace(/^0+/, "");
  if (digits.startsWith("880") && digits.length >= 11) {
    return digits.slice(3);
  }
  return digits || norm;
};

// Optimal String Alignment (Damerau-Levenshtein: treats swapped adjacent digits as distance 1)
const damerauLevenshtein = (a, b) => {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(
        dp[i - 1][j] + 1,
        dp[i][j - 1] + 1,
        dp[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
};

// Build selective MongoDB regexes so we don't scan the whole DB for typos
const buildPhoneCandidateConditions = (rawPhone) => {
  const norm = normalizePhone(rawPhone);
  const comp = toComparableDigits(rawPhone);
  if (!comp || comp.length < 7) return [];

  const conditions = [];
  const exactRx = phoneRegex(norm);
  if (exactRx) conditions.push({ phone: exactRx });

  // Partial prefix match while agent is still typing (7-9 digits)
  if (comp.length >= 7 && comp.length < 10) {
    const body = comp.split("").join("\\D*");
    conditions.push({
      phone: new RegExp(`^[\\D0]*(?:880\\D*0?\\D*)?${body}`),
    });
  }

  // Selective 4-digit chunk regexes across the tail for distance <= 2 typos
  if (comp.length >= 9) {
    const sub = comp.length >= 10 ? comp.slice(-8) : comp.slice(-7);
    const chunks = new Set();

    if (sub.length >= 4) {
      chunks.add(sub.slice(0, 4));
      chunks.add(sub.slice(-4));
    }
    if (sub.length >= 6) {
      chunks.add(sub.slice(2, 6));
    }

    chunks.forEach((chunk) => {
      conditions.push({
        phone: new RegExp(chunk.split("").join("\\D*")),
      });
    });

    // Handles split typos or swaps right across the middle boundary
    if (sub.length === 8) {
      const head2 = sub.slice(0, 2).split("").join("\\D*");
      const tail2 = sub.slice(-2).split("").join("\\D*");
      conditions.push({
        phone: new RegExp(`${head2}(?:\\D*\\d){3,5}\\D*${tail2}\\D*$`),
      });
      conditions.push({
        phone: new RegExp(
          `${sub[0]}\\D*${sub[1]}(?:\\D*\\d){1,3}\\D*${sub[4]}\\D*${sub[5]}`,
        ),
      });
    }
  }

  return conditions;
};

const evaluateCourseRelation = (
  hasCourseInput,
  incomingCourses,
  existingCourses,
) => {
  const overlap = incomingCourses.filter((c) => existingCourses.includes(c));
  const incomingCounselling = incomingCourses.includes("Counselling");
  const existingCounselling = existingCourses.includes("Counselling");

  if (!hasCourseInput) {
    if (existingCounselling) {
      return {
        courseStatus: "COUNSELLING_CONFLICT",
        isCourseConflict: true,
        matchedCourses: existingCourses,
      };
    }
    return {
      courseStatus: "NO_COURSE_SELECTED_YET",
      isCourseConflict: false,
      matchedCourses: [],
    };
  }

  if (incomingCounselling || existingCounselling) {
    return {
      courseStatus: "COUNSELLING_CONFLICT",
      isCourseConflict: true,
      matchedCourses: overlap.length > 0 ? overlap : existingCourses,
    };
  }

  if (overlap.length > 0) {
    return {
      courseStatus: "EXACT_COURSE_MATCH",
      isCourseConflict: true,
      matchedCourses: overlap,
    };
  }

  return {
    courseStatus: "DIFFERENT_COURSE",
    isCourseConflict: false,
    matchedCourses: [],
  };
};

// ---------- Similarity Check API ----------

export const checkLeadSimilarity = async (req, res) => {
  try {
    const {
      phone = "",
      fblink = "",
      orderNumber = null,
      courses = [],
      interstedCourse = "",
      excludeLeadId = null, // optional: useful on Edit Lead forms
    } = req.body || {};

    const cleanPhone = String(phone || "").trim();
    const cleanFb = String(fblink || "").trim();
    const parsedOrder =
      orderNumber !== undefined &&
      orderNumber !== null &&
      String(orderNumber).trim() !== ""
        ? Number(orderNumber)
        : null;
    const cleanOrder =
      Number.isFinite(parsedOrder) && parsedOrder !== 0 ? parsedOrder : null;

    const hasCourseInput =
      (Array.isArray(courses) &&
        courses.some((c) => Boolean(c?.courseName?.trim()))) ||
      Boolean(String(interstedCourse || "").trim());

    const incomingCourses = getCourseNames({ courses, interstedCourse });
    const inputNormPhone = normalizePhone(cleanPhone);
    const inputCompPhone = toComparableDigits(cleanPhone);

    // Build MongoDB query
    const orConditions = [];
    if (cleanOrder) {
      orConditions.push({ orderNumber: cleanOrder });
    }
    if (cleanFb) {
      orConditions.push({ fblink: cleanFb });
    }
    if (inputCompPhone.length >= 7) {
      orConditions.push(...buildPhoneCandidateConditions(cleanPhone));
    }

    if (orConditions.length === 0) {
      return res.status(200).json({
        success: true,
        hasMatches: false,
        hasBlockingDuplicate: false,
        matches: [],
      });
    }

    const query = { $or: orConditions };
    if (excludeLeadId) {
      query._id = { $ne: excludeLeadId };
    }

    const candidates = await lead.find(query).limit(50).lean();

    const matchedResults = [];

    for (const doc of candidates) {
      const orderMatched = Boolean(
        cleanOrder && Number(doc.orderNumber) === cleanOrder,
      );
      const fbMatched = Boolean(
        cleanFb && String(doc.fblink || "").trim() === cleanFb,
      );

      const docNormPhone = normalizePhone(doc.phone);
      const docCompPhone = toComparableDigits(doc.phone);

      let phoneMatchType = "NONE"; // EXACT | SIMILAR | PARTIAL_PREFIX | NONE
      let editDistance = null;
      let similarityScore = 0;

      if (inputCompPhone.length >= 7 && docCompPhone) {
        if (inputNormPhone && docNormPhone && inputNormPhone === docNormPhone) {
          phoneMatchType = "EXACT";
          editDistance = 0;
          similarityScore = 100;
        } else if (
          inputCompPhone.length < 10 &&
          docCompPhone.startsWith(inputCompPhone)
        ) {
          phoneMatchType = "PARTIAL_PREFIX";
          editDistance = docCompPhone.length - inputCompPhone.length;
          similarityScore = Math.round(
            (inputCompPhone.length / docCompPhone.length) * 100,
          );
        } else if (inputCompPhone.length >= 9) {
          const dist = damerauLevenshtein(inputCompPhone, docCompPhone);
          const maxAllowedDist = inputCompPhone.length >= 10 ? 2 : 1;

          if (dist <= maxAllowedDist) {
            phoneMatchType = "SIMILAR";
            editDistance = dist;
            const maxLen = Math.max(inputCompPhone.length, docCompPhone.length);
            similarityScore = Math.max(
              0,
              Math.round(((maxLen - dist) / maxLen) * 100),
            );
          }
        }
      }

      // Discard false-positive regex candidates
      if (!orderMatched && !fbMatched && phoneMatchType === "NONE") {
        continue;
      }

      const existingCourses = getDbStoredCourses(doc);
      const courseEval = evaluateCourseRelation(
        hasCourseInput,
        incomingCourses,
        existingCourses,
      );

      let matchType = "";
      let severity = "info"; // "error" (blocked) | "warning" | "info"
      let willBlockOnSubmit = false;
      let warningMessage = "";

      if (orderMatched) {
        matchType = "EXACT_ORDER_DUPLICATE";
        severity = "error";
        willBlockOnSubmit = true;
        warningMessage = `Order number ${cleanOrder} already exists.`;
      } else if (phoneMatchType === "EXACT" || fbMatched) {
        const via =
          phoneMatchType === "EXACT" ? "Phone number" : "Facebook link";
        if (courseEval.isCourseConflict) {
          matchType = "EXACT_DUPLICATE";
          severity = "error";
          willBlockOnSubmit = true;
          warningMessage = `${via} and course match an existing lead (${
            courseEval.matchedCourses.join(", ") || "Counselling"
          }). Submitting will be blocked as a duplicate.`;
        } else {
          matchType = "SAME_NUMBER_DIFFERENT_COURSE";
          severity = "warning";
          willBlockOnSubmit = false;
          warningMessage =
            courseEval.courseStatus === "NO_COURSE_SELECTED_YET"
              ? `${via} already exists in the database (Course: ${
                  existingCourses.join(", ") || "Not provided"
                }).`
              : `${via} matches completely, but for a different course (${
                  existingCourses.join(", ") || "Not provided"
                }).`;
        }
      } else {
        // SIMILAR or PARTIAL_PREFIX phone match
        if (courseEval.isCourseConflict) {
          matchType = "SIMILAR_NUMBER_SAME_COURSE";
          severity = "warning";
          willBlockOnSubmit = false;
          warningMessage =
            phoneMatchType === "PARTIAL_PREFIX"
              ? `Number starts like an existing lead (${doc.phone}) with the same course (${
                  courseEval.matchedCourses.join(", ") || "Counselling"
                }).`
              : `Very similar phone number (${doc.phone}, ${similarityScore}% match) with the same course (${
                  courseEval.matchedCourses.join(", ") || "Counselling"
                }). Check for a typo!`;
        } else {
          matchType = "SIMILAR_NUMBER_DIFFERENT_COURSE";
          severity = "info";
          willBlockOnSubmit = false;
          warningMessage =
            phoneMatchType === "PARTIAL_PREFIX"
              ? `Number starts like an existing lead (${doc.phone}) for another course (${
                  existingCourses.join(", ") || "Not provided"
                }).`
              : `Similar phone number (${doc.phone}, ${similarityScore}% match) exists for another course (${
                  existingCourses.join(", ") || "Not provided"
                }).`;
        }
      }

      matchedResults.push({
        matchType,
        severity,
        willBlockOnSubmit,
        warningMessage,
        phoneMatchType,
        fbMatched,
        orderMatched,
        editDistance,
        similarityScore,
        courseStatus: courseEval.courseStatus,
        matchedCourses: courseEval.matchedCourses,
        existingCourses,
        lead: doc,
      });
    }

    // Batch-fetch agent names for all matched leads in 1 query
    const ownerEmails = [
      ...new Set(
        matchedResults
          .map(({ lead: doc }) =>
            doc.assignTo && doc.assignTo !== "N/A"
              ? doc.assignTo
              : doc.createdBy,
          )
          .filter(Boolean),
      ),
    ];

    const ownerUsers =
      ownerEmails.length > 0
        ? await user
            .find({ email: { $in: ownerEmails } })
            .select("name email")
            .lean()
        : [];
    const userMap = new Map(ownerUsers.map((u) => [u.email, u.name]));

    const enrichedMatches = matchedResults.map((item) => {
      const doc = item.lead;
      const ownerEmail =
        doc.assignTo && doc.assignTo !== "N/A" ? doc.assignTo : doc.createdBy;

      return {
        ...item,
        leadId: doc.uniqueID || doc._id,
        ownerEmail: ownerEmail || null,
        agentName: userMap.get(ownerEmail) || ownerEmail || "Unknown",
      };
    });

    // Sort highest risk / closest match first
    const priority = {
      EXACT_ORDER_DUPLICATE: 1,
      EXACT_DUPLICATE: 2,
      SAME_NUMBER_DIFFERENT_COURSE: 3,
      SIMILAR_NUMBER_SAME_COURSE: 4,
      SIMILAR_NUMBER_DIFFERENT_COURSE: 5,
    };

    enrichedMatches.sort((a, b) => {
      const pDiff =
        (priority[a.matchType] || 99) - (priority[b.matchType] || 99);
      if (pDiff !== 0) return pDiff;
      return b.similarityScore - a.similarityScore;
    });

    return res.status(200).json({
      success: true,
      hasMatches: enrichedMatches.length > 0,
      hasBlockingDuplicate: enrichedMatches.some((m) => m.willBlockOnSubmit),
      totalMatches: enrichedMatches.length,
      matches: enrichedMatches,
    });
  } catch (error) {
    console.error("checkLeadSimilarity error:", error);
    return res.status(500).json({ error: error.message });
  }
};

// export const updateSingleCreatedLead = async (req, res) => {
//   try {
//     const { id } = req.params;

//     const result = await lead.findByIdAndUpdate(id, req.body, {
//       new: true, // return updated document
//       runValidators: true, // apply schema validation
//     });

//     if (!result) {
//       return res.status(404).json({
//         success: false,
//         message: "Lead not found",
//       });
//     }

//     res.status(200).json({
//       success: true,
//       data: result,
//     });
//   } catch (error) {
//     res.status(400).json({
//       success: false,
//       error: error.message,
//     });
//   }
// };

export const updateSingleCreatedLead = async (req, res) => {
  try {
    const { id } = req.params;
    const updates = { ...req.body };

    const leadDoc = await lead.findById(id).lean();
    if (!leadDoc) {
      return res
        .status(404)
        .json({ success: false, message: "Lead not found" });
    }

    // ---------- helpers (same logic as createSingleLead) ----------
    const getCourseNames = (l) => {
      if (Array.isArray(l.courses) && l.courses.length > 0) {
        return l.courses.map((c) => c.courseName?.trim()).filter(Boolean);
      }
      if (l.interstedCourse) return [l.interstedCourse.trim()];
      return ["not provided"];
    };

    const normalizePhone = (raw) => {
      let d = String(raw || "")
        .replace(/\D/g, "")
        .replace(/^00/, "");
      if (!d) return "";
      const isBD =
        d.startsWith("880") ||
        (d.length === 11 && d.startsWith("01")) ||
        (d.length === 10 && d.startsWith("1"));
      if (isBD) return "880" + d.slice(-10);
      return d.replace(/^0+/, "");
    };

    const phoneRegex = (norm) => {
      if (!norm) return null;
      const isBD = norm.startsWith("880") && norm.length === 13;
      const core = isBD ? norm.slice(3) : norm;
      const body = core.split("").join("\\D*");
      const prefix = isBD ? "^\\D*(?:(?:00)?880\\D*)?0?\\D*" : "^[\\D0]*";
      return new RegExp(prefix + body + "\\D*$");
    };

    // ---------- DUPLICATE CHECK ----------
    // Only runs if a field that affects duplicates is being changed
    const duplicateFields = ["phone", "fblink", "courses", "orderNumber"];
    const needsCheck = duplicateFields.some((f) => updates[f] !== undefined);

    if (needsCheck) {
      // Merge incoming values over the existing lead
      const merged = {
        phone: String(updates.phone ?? leadDoc.phone ?? "").trim(),
        fblink: String(updates.fblink ?? leadDoc.fblink ?? "").trim(),
        courses: updates.courses ?? leadDoc.courses,
        interstedCourse: leadDoc.interstedCourse,
        orderNumber:
          updates.orderNumber !== undefined
            ? updates.orderNumber
              ? Number(updates.orderNumber)
              : null
            : leadDoc.orderNumber,
      };

      let duplicateQuery = null;

      if (merged.orderNumber) {
        duplicateQuery = { orderNumber: merged.orderNumber };
      } else {
        const courseNames = getCourseNames(merged);
        const isNewCounselling = courseNames.includes("Counselling");

        const courseCondition = isNewCounselling
          ? [{ _id: { $exists: true } }]
          : [
              { "courses.courseName": { $in: courseNames } },
              { interstedCourse: { $in: courseNames } },
              { "courses.courseName": "Counselling" },
              { interstedCourse: "Counselling" },
            ];

        const matchConditions = [];

        const phoneRx = phoneRegex(normalizePhone(merged.phone));
        if (phoneRx) {
          matchConditions.push({ phone: phoneRx, $or: courseCondition });
        }
        if (merged.fblink) {
          matchConditions.push({ fblink: merged.fblink, $or: courseCondition });
        }

        if (matchConditions.length > 0) {
          duplicateQuery = { $or: matchConditions };
        }
      }

      if (duplicateQuery) {
        // exclude the lead being edited
        const existingLead = await lead
          .findOne({ $and: [{ _id: { $ne: id } }, duplicateQuery] })
          .lean();

        if (existingLead) {
          const ownerEmail =
            existingLead.assignTo && existingLead.assignTo !== "N/A"
              ? existingLead.assignTo
              : existingLead.createdBy;

          const userDetails = await user
            .findOne({ email: ownerEmail })
            .select("name")
            .lean();
          const agentName = userDetails?.name || ownerEmail || "Unknown";
          const leadId = existingLead.uniqueID || existingLead._id;

          const message = merged.orderNumber
            ? `Order number ${merged.orderNumber} already exists. This lead is already taken by ${agentName}. Lead ID: ${leadId}`
            : `This lead is already taken by ${agentName}. Lead ID: ${leadId}`;

          return res.status(409).json({
            success: false,
            error: message,
            message,
            agentName,
            leadId,
          });
        }
      }
    }

    // ---------- CHANGE TRACKING NOTE ----------
    const currentUser = updates.lastModifiedBy || "Unknown User";
    const trackedFields = [
      "name",
      "phone",
      "fblink",
      "email",
      "address",
      "orderNumber",
    ];
    const parts = [];

    for (const key of trackedFields) {
      if (updates[key] === undefined) continue;
      const oldVal = String(leadDoc[key] ?? "").trim();
      const newVal = String(updates[key] ?? "").trim();
      if (oldVal === newVal) continue;

      if (!newVal) parts.push(`cleared ${key}`);
      else if (!oldVal) parts.push(`set ${key} to "${newVal}"`);
      else parts.push(`changed ${key} from "${oldVal}" to "${newVal}"`);
    }

    if (Array.isArray(updates.courses)) {
      const oldNames = (leadDoc.courses || [])
        .map((c) => c.courseName)
        .filter(Boolean);
      const newNames = updates.courses.map((c) => c.courseName).filter(Boolean);
      const added = newNames.filter((n) => !oldNames.includes(n));
      const removed = oldNames.filter((n) => !newNames.includes(n));
      added.forEach((n) => parts.push(`added course "${n}"`));
      removed.forEach((n) => parts.push(`removed course "${n}"`));
    }

    const updateOps = { $set: updates };
    delete updates.note; // avoid overwriting existing notes

    if (parts.length > 0) {
      updateOps.$push = {
        note: { text: `${parts.join(".\n\n")}.`, by: currentUser },
      };
    }

    // ---------- SAVE ----------
    const result = await lead.findByIdAndUpdate(id, updateOps, {
      new: true,
      runValidators: true,
    });

    res.status(200).json({ success: true, data: result });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
};

export const getAllLeads = async (req, res) => {
  try {
    console.log("hit");

    const {
      status,
      course,
      courseType,
      search,
      sort,
      interstedSeminar,
      limit,
      currentPage,
      createdBy,
      assignTo,
      leadStatus,
      stage,
      assignDate,
      createdDate,
      paymentMode,
      assignStartDate,
      assignEndDate,
      createdStartDate,
      createdEndDate,
      paymentStartDate,
      paymentEndDate,
      showOnlyFollowups,
      followUpDate,
      followupStartDate,
      followupEndDate,
      showOnlyMissedFollowUps,
      showOnlyMissedPayments,
      fields,
      lock,
      leadSource,
      upcomingPaymentsDate,
      missedFollowUpDate,
    } = req.query;

    const createdStartDateFormat = new Date(createdStartDate);
    const createdEndDateFormat = new Date(createdEndDate);

    if (createdEndDateFormat.getUTCHours() === 18) {
      createdEndDateFormat.setUTCDate(createdEndDateFormat.getUTCDate() + 1);
      createdEndDateFormat.setUTCHours(17, 59, 59, 999);
    } else {
      createdEndDateFormat.setUTCHours(23, 59, 59, 999);
    }

    const assignStartDateFormat = new Date(assignStartDate);
    const assignEndDateFormat = new Date(assignEndDate);

    if (assignEndDateFormat.getUTCHours() === 18) {
      assignEndDateFormat.setUTCDate(assignEndDateFormat.getUTCDate() + 1);
      assignEndDateFormat.setUTCHours(17, 59, 59, 999);
    } else {
      assignEndDateFormat.setUTCHours(23, 59, 59, 999);
    }

    const paymentStartDateFormat = new Date(paymentStartDate);

    const paymentEndDateFormat = new Date(paymentEndDate);
    if (paymentEndDateFormat.getUTCHours() === 18) {
      paymentEndDateFormat.setUTCDate(paymentEndDateFormat.getUTCDate() + 1);
      paymentEndDateFormat.setUTCHours(17, 59, 59, 999);
    } else {
      paymentEndDateFormat.setUTCHours(23, 59, 59, 999);
    }

    const filter = {};
    let sortOption;

    if (status && status !== "All") {
      filter.assignStatus = status;
    }

    // Build one combined $elemMatch on courses[] — course/courseType AND
    // payment-date now both need to constrain the SAME course array,
    // so they must live inside a single $elemMatch object, not two
    // separate assignments to filter.courses (the second would clobber the first)
    const courseElemMatch = {};

    if (course && course !== "All") {
      courseElemMatch.courseName = course;
    }
    if (courseType && courseType !== "All") {
      courseElemMatch.courseType = courseType;
    }

    console.log(paymentEndDateFormat);
    console.log(paymentEndDateFormat);

    if (paymentStartDate && paymentEndDate && paymentMode == "DateRange") {
      courseElemMatch.history = {
        $elemMatch: {
          date: {
            $gte: paymentStartDateFormat,
            $lte: paymentEndDateFormat,
          },
        },
      };
    }

    if (Object.keys(courseElemMatch).length > 0) {
      filter.courses = { $elemMatch: courseElemMatch };
    }

    let phoneSearchClean = null;
    if (search) {
      let digitsOnly = search.replace(/[^\d]/g, ""); // strip +, spaces, dashes
      digitsOnly = digitsOnly.replace(/^880/, ""); // strip country code
      digitsOnly = digitsOnly.replace(/^0/, ""); // strip leading trunk 0
      phoneSearchClean = digitsOnly;
    }

    if (search && search.trim()) {
      const searchOr = buildSearchOr(search);
      if (searchOr) {
        filter.$or = searchOr;
      }
    }

    if (assignTo && assignTo !== "All") {
      filter.assignTo = assignTo;
    }

    if (createdBy) {
      filter.createdBy = createdBy;
    }

    if (leadStatus && leadStatus !== "All") {
      if (leadStatus == "Contacted") {
        filter.leadStatus = { $ne: "Pending" };
      } else {
        filter.leadStatus = leadStatus;
      }
    }

    if (interstedSeminar && interstedSeminar !== "All") {
      filter.interstedSeminar = interstedSeminar;
    }

    if (stage && stage !== "All") {
      if (stage == "Pending") filter.leadStatus = stage;
      else filter.leadStatus = { $ne: "Pending" };
    }

    if (createdDate === "DateRange" && createdStartDate && createdEndDate) {
      filter.createdAt = {
        $gte: createdStartDateFormat,
        $lte: createdEndDateFormat,
      };
    }
    if (assignDate === "DateRange" && assignStartDate && assignEndDate) {
      filter.assignDate = {
        $gte: assignStartDateFormat,
        $lte: assignEndDateFormat,
      };
    }
    console.log({ paymentStartDateFormat, paymentEndDateFormat });

    if (showOnlyFollowups === "true") {
      filter.followUpDate = { $exists: true, $ne: null };
    }

    if (followUpDate && followUpDate !== "All") {
      const { start, end } = getDateRange(followUpDate, "followup");
      if (start && end) filter.followUpDate = { $gte: start, $lte: end };
    }

    if (upcomingPaymentsDate && upcomingPaymentsDate !== "None") {
      if (upcomingPaymentsDate === "All") {
        const now = new Date();
        const localNow = new Date(
          now.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
        );
        const startOfToday = new Date(localNow.setHours(0, 0, 0, 0));

        filter.nextEstimatedPaymentDate = {
          $exists: true,
          $gte: startOfToday,
        };
      } else {
        const { start, end } = getDateRange(upcomingPaymentsDate, "followup");
        if (start && end) {
          filter.nextEstimatedPaymentDate = { $gte: start, $lte: end };
        }
      }
    }

    // Handle Follow Up Date Range or Presets
    if (followUpDate === "DateRange") {
      const fStart = followupStartDate || req.query.followUpStartDate;
      const fEnd = followupEndDate || req.query.followUpEndDate;

      if (fStart && fEnd) {
        const followUpStartDateFormat = new Date(fStart);
        const followUpEndDateFormat = new Date(fEnd);

        // FIX: Added the 18:00 UTC shift check to mirror the payment logic
        if (followUpEndDateFormat.getUTCHours() === 18) {
          followUpEndDateFormat.setUTCDate(
            followUpEndDateFormat.getUTCDate() + 1,
          );
          followUpEndDateFormat.setUTCHours(17, 59, 59, 999);
        } else {
          followUpEndDateFormat.setUTCHours(23, 59, 59, 999);
        }

        filter.followUpDate = {
          $gte: followUpStartDateFormat,
          $lte: followUpEndDateFormat,
        };
      }
    } else if (followUpDate && followUpDate !== "All") {
      const { start, end } = getDateRange(followUpDate, "followup");
      if (start && end) filter.followUpDate = { $gte: start, $lte: end };
    }

    if (showOnlyMissedFollowUps === "true") {
      const now = new Date();
      const bdNow = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
      );

      filter.followUpDate = {
        $exists: true,
        $ne: null,
        $lt: bdNow,
      };
    }

    if (showOnlyMissedPayments === "true") {
      const now = new Date();
      const bdNow = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
      );

      filter.nextEstimatedPaymentDate = {
        $exists: true,
        $ne: null,
        $lt: bdNow,
      };
    }

    if (lock && lock !== "All") {
      filter.isLocked = lock == "Locked" ? true : false;
    }

    if (leadSource && leadSource !== "All") {
      filter.leadSource = leadSource;
    }

    if (sort === "Ascending") {
      sortOption = { createdAt: 1, _id: 1 };
    } else if (sort === "Descending") {
      sortOption = { createdAt: -1, _id: -1 };
    } else if (sort === "Last Modified") {
      sortOption = { updatedAt: -1, _id: -1 };
    } else {
      sortOption = { createdAt: -1, _id: -1 };
    }

    let projection = null;
    if (fields === "table") {
      projection =
        "_id name email phone address interstedCourse leadStatus assignStatus createdAt isLocked interstedCourseType courses";
    }

    console.log(filter);

    const skip = (limit ? limit : 50) * ((currentPage ? currentPage : 1) - 1);

    const leadRes = await lead
      .find(filter, projection)
      .sort(sortOption)
      .allowDiskUse()
      .skip(skip)
      .limit(limit ? limit : 50)
      .lean();

    res.status(200).json(leadRes);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

// 4370673  buy one get one
// 4374122  with discoutn applied
// 4374060  1 person 3 order

// controllers/orderController.js

export const getOrderDetails = async (req, res) => {
  const { phone } = req.query;
  console.log(phone);
  const orderNumber = req.params.id;

  if (!phone || typeof phone !== "string") {
    return res.status(400).json({
      success: false,
      message: "Phone query parameter is required.",
    });
  }

  try {
    // Check current user's role
    const currentUser = await user
      .findOne({ email: req.user.email.toLowerCase() }, { role: 1 })
      .lean();

    const isAdmin =
      currentUser?.role === "admin" || currentUser?.role === "manager";

    // 0. Prevent duplicate order unless admin is just checking
    if (orderNumber && !isAdmin) {
      const query = { orderNumber: Number(orderNumber) };
      if (req.query.leadId) {
        query._id = { $ne: req.query.leadId }; // 👈 Ignores the current lead ID!
      }

      const existingOrder = await lead.findOne(query).lean();

      if (existingOrder) {
        // 🚨 LOG MATCHED LEAD _ID TO TERMINAL
        console.log("==========================================");
        console.log("❌ ORDER NUMBER ALREADY EXISTS IN DB");
        console.log("Order Number Searched:", orderNumber);
        console.log("MATCHED LEAD _id:", existingOrder._id);
        console.log("Matched Lead Name:", existingOrder.name || "N/A");
        console.log("Matched Lead Phone:", existingOrder.phone || "N/A");
        console.log("==========================================");

        return res.status(400).json({
          success: false,
          message: `Order #${orderNumber} is used by Lead ID: ${existingOrder._id}`,
          matchedLeadId: existingOrder._id,
          isUsed: true,
        });
      }
    }

    // Fetch WooCommerce order
    const credentials = Buffer.from(
      `${process.env.WC_KEY}:${process.env.WC_SECRET}`,
    ).toString("base64");

    const response = await axios.get(
      `https://eshikhon.com.bd/wp-json/wc/v3/orders/${orderNumber}`,
      {
        headers: {
          Authorization: `Basic ${credentials}`,
        },
      },
    );

    const order = response.data;

    // return  res.status(404).json(order) ;

    // Normal users can only view their own orders
    if (!isAdmin) {
      const orderPhone = order.billing?.phone?.toLowerCase() || "";

      console.log(orderPhone);

      if (orderPhone.includes()) {
        return res.status(403).json({
          success: false,
          message: "This order does not belong to this customer.",
        });
      }
    }

    if (!order.line_items?.length) {
      return res.status(404).json({
        message: "No courses found in this order",
      });
    }

    const courses = order.line_items
      .map((item) => {
        const rawName = item.name;
        const cleanedName = rawName.replace(/\s*\(.*?\)\s*/g, "").trim();

        let type = "Online";
        if (rawName.toLowerCase().includes("offline course")) type = "Offline";
        else if (rawName.toLowerCase().includes("video course"))
          type = "Video Course";
        else if (rawName.toLowerCase().includes("download link"))
          type = "Download Course";

        const originalPrice = parseFloat(item.subtotal || "0");
        const total = parseFloat(item.total || "0");
        const discount = Math.max(originalPrice - total, 0);

        return {
          courseName: rawName,
          cleanedName,
          type,
          originalPrice,
          discount,
          total,
        };
      })
      .filter((c) => c.type !== "Video Course");

    res.json({
      status: order.status,
      customerPhone: order.billing?.phone || "",
      orderCompletionDate: order.date_completed,
      ordercreationDate: order.date_created,
      courses,
    });
  } catch (error) {
    console.error(error);

    if (error.response?.status === 404) {
      return res.status(404).json({
        message: `Order #${orderNumber} not found.`,
      });
    }

    res.status(500).json({
      message: "Internal Server Error",
    });
  }
};

export const getLeadSources = async (req, res) => {
  try {
    console.log("hit /getLeadSources");

    const sources = await lead.aggregate([
      {
        $match: {
          leadSource: { $exists: true, $ne: null, $ne: "" },
        },
      },
      {
        $group: {
          _id: "$leadSource",
        },
      },
      {
        $project: {
          _id: 0,
          leadSource: "$_id",
        },
      },
    ]);

    // Extract array of strings
    const uniqueSources = sources.map((item) => item.leadSource);

    res.status(200).json(uniqueSources);
  } catch (error) {
    console.error("Error fetching lead sources:", error);
    res.status(500).json({ error: error.message });
  }
};

export const getInterestedCourses = async (req, res) => {
  try {
    console.log("hit /getInterestedCourses");

    const { agentEmail } = req.query;

    // Filter leads that have at least one course in the array
    const leadMatch = {
      "courses.courseName": {
        $exists: true,
        $nin: [null, "", "not provided", "Not Provided"],
      },
    };

    // Filter only leads assigned to this agent
    if (agentEmail) {
      leadMatch.assignTo = agentEmail.toLowerCase();
    }

    const [leadCourses, dbCourses] = await Promise.all([
      lead.aggregate([
        // Step 1: Match leads matching agent and containing course data
        {
          $match: leadMatch,
        },
        // Step 2: Unwind the courses array
        {
          $unwind: "$courses",
        },
        // Step 3: Match valid courseName inside unwound array elements
        {
          $match: {
            "courses.courseName": {
              $exists: true,
              $nin: [null, "", "not provided", "Not Provided"],
            },
          },
        },
        // Step 4: Group by unique courseName
        {
          $group: {
            _id: "$courses.courseName",
          },
        },
        // Step 5: Format output to match { name: "Course Name" }
        {
          $project: {
            _id: 0,
            name: "$_id",
          },
        },
      ]),

      // Fetch master courses list from Course model
      course.find({}, { name: 1, _id: 0 }),
    ]);

    const leadCourseNames = leadCourses
      .map((item) => item.name)
      .filter(Boolean);
    const dbCourseNames = dbCourses.map((item) => item.name).filter(Boolean);

    // Merge and remove duplicates
    const uniqueCourses = [...new Set([...leadCourseNames, ...dbCourseNames])];

    // Sort alphabetically
    uniqueCourses.sort();

    res.status(200).json(uniqueCourses);
  } catch (error) {
    console.error("Error fetching course filters:", error);
    res.status(500).json({ error: error.message });
  }
};

export const getLeadsCount = async (req, res) => {
  try {
    console.log("hit getLeadsCount");

    const {
      status,
      course,
      courseType, // Added
      search,
      sort,
      interstedSeminar,
      limit,
      currentPage,
      createdBy,
      createdDate,
      createdStartDate,
      createdEndDate,
      assignTo,
      leadStatus,
      stage,
      assignDate,
      paymentMode,
      assignStartDate,
      assignEndDate,
      paymentStartDate,
      paymentEndDate,
      showOnlyFollowups,
      followUpDate,
      followupStartDate, // Added
      followupEndDate, // Added
      showOnlyMissedFollowUps,
      showOnlyMissedPayments,
      fields,
      lock,
      leadSource,
      upcomingPaymentsDate,
      missedFollowUpDate,
    } = req.query;

    const filter = {};
    const assignStartDateFormat = new Date(assignStartDate);
    const assignEndDateFormat = new Date(assignEndDate);

    if (assignEndDateFormat.getUTCHours() === 18) {
      assignEndDateFormat.setUTCDate(assignEndDateFormat.getUTCDate() + 1);
      assignEndDateFormat.setUTCHours(17, 59, 59, 999);
    } else {
      assignEndDateFormat.setUTCHours(23, 59, 59, 999);
    }
    const paymentStartDateFormat = new Date(paymentStartDate);
    const paymentEndDateFormat = new Date(paymentEndDate);

    if (paymentEndDateFormat.getUTCHours() === 18) {
      paymentEndDateFormat.setUTCDate(paymentEndDateFormat.getUTCDate() + 1);
      paymentEndDateFormat.setUTCHours(17, 59, 59, 999);
    } else {
      paymentEndDateFormat.setUTCHours(23, 59, 59, 999);
    }

    const createdStartDateFormat = new Date(createdStartDate);
    const createdEndDateFormat = new Date(createdEndDate);

    if (createdEndDateFormat.getUTCHours() === 18) {
      createdEndDateFormat.setUTCDate(createdEndDateFormat.getUTCDate() + 1);
      createdEndDateFormat.setUTCHours(17, 59, 59, 999);
    } else {
      createdEndDateFormat.setUTCHours(23, 59, 59, 999);
    }

    // 1. Status
    if (status && status !== "All") {
      filter.assignStatus = status;
    }

    // 2. Combined Course & Payment ElemMatch (Mirrored from getAllLeads)
    const courseElemMatch = {};

    if (course && course !== "All") {
      courseElemMatch.courseName = course;
    }
    if (courseType && courseType !== "All") {
      courseElemMatch.courseType = courseType;
    }

    if (paymentStartDate && paymentEndDate && paymentMode == "DateRange") {
      courseElemMatch.history = {
        $elemMatch: {
          date: {
            $gte: paymentStartDateFormat,
            $lte: paymentEndDateFormat,
          },
        },
      };
    }

    if (Object.keys(courseElemMatch).length > 0) {
      filter.courses = { $elemMatch: courseElemMatch };
    }

    // 3. Search Logic with Phone Sanitization & ID Search (Mirrored from getAllLeads)
    let phoneSearchClean = null;
    if (search) {
      let digitsOnly = search.replace(/[^\d]/g, "");
      digitsOnly = digitsOnly.replace(/^880/, "");
      digitsOnly = digitsOnly.replace(/^0/, "");
      phoneSearchClean = digitsOnly;
    }

    if (search && search.trim()) {
      const searchOr = buildSearchOr(search);
      if (searchOr) {
        filter.$or = searchOr;
      }
    }

    // 4. AssignTo
    if (assignTo && assignTo !== "All") {
      filter.assignTo = assignTo;
    }

    // 5. CreatedBy
    if (createdBy) {
      filter.createdBy = createdBy;
    }

    // 6. LeadStatus
    if (leadStatus && leadStatus !== "All") {
      if (leadStatus == "Contacted") {
        filter.leadStatus = { $ne: "Pending" };
      } else {
        filter.leadStatus = leadStatus;
      }
    }

    // 7. Seminar
    if (interstedSeminar && interstedSeminar !== "All") {
      filter.interstedSeminar = interstedSeminar;
    }

    // 8. Stage
    if (stage && stage !== "All") {
      if (stage === "Pending") filter.leadStatus = stage;
      else filter.leadStatus = { $ne: "Pending" };
    }

    // 9. AssignDate (Added exact condition check from getAllLeads)
    if (assignDate === "DateRange" && assignStartDate && assignEndDate) {
      filter.assignDate = {
        $gte: assignStartDateFormat,
        $lte: assignEndDateFormat,
      };
    }

    if (createdDate === "DateRange" && createdStartDate && createdEndDate) {
      filter.createdAt = {
        $gte: createdStartDateFormat,
        $lte: createdEndDateFormat,
      };
    }

    // 10. Follow Ups Existence
    if (showOnlyFollowups === "true") {
      filter.followUpDate = { $exists: true, $ne: null };
    }

    // 11. Upcoming Payments
    if (upcomingPaymentsDate && upcomingPaymentsDate !== "None") {
      if (upcomingPaymentsDate === "All") {
        const now = new Date();
        const localNow = new Date(
          now.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
        );
        const startOfToday = new Date(localNow.setHours(0, 0, 0, 0));

        filter.nextEstimatedPaymentDate = {
          $exists: true,
          $gte: startOfToday,
        };
      } else {
        const { start, end } = getDateRange(upcomingPaymentsDate, "followup");
        if (start && end) {
          filter.nextEstimatedPaymentDate = { $gte: start, $lte: end };
        }
      }
    }

    // 12. Follow Up Date Range & Presets (Mirrored from getAllLeads)
    if (followUpDate === "DateRange") {
      const fStart = followupStartDate || req.query.followUpStartDate;
      const fEnd = followupEndDate || req.query.followUpEndDate;

      if (fStart && fEnd) {
        const followUpStartDateFormat = new Date(fStart);
        const followUpEndDateFormat = new Date(fEnd);

        // FIX: Added the 18:00 UTC shift check to mirror the payment logic
        if (followUpEndDateFormat.getUTCHours() === 18) {
          followUpEndDateFormat.setUTCDate(
            followUpEndDateFormat.getUTCDate() + 1,
          );
          followUpEndDateFormat.setUTCHours(17, 59, 59, 999);
        } else {
          followUpEndDateFormat.setUTCHours(23, 59, 59, 999);
        }

        filter.followUpDate = {
          $gte: followUpStartDateFormat,
          $lte: followUpEndDateFormat,
        };
      }
    } else if (followUpDate && followUpDate !== "All") {
      const { start, end } = getDateRange(followUpDate, "followup");
      if (start && end) filter.followUpDate = { $gte: start, $lte: end };
    }

    // 13. Missed Follow Ups Boolean
    if (showOnlyMissedFollowUps === "true") {
      const now = new Date();
      const bdNow = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
      );

      filter.followUpDate = {
        $exists: true,
        $ne: null,
        $lt: bdNow,
      };
    }

    // 14. Missed Payments Boolean
    if (showOnlyMissedPayments === "true") {
      const now = new Date();
      const bdNow = new Date(
        now.toLocaleString("en-US", { timeZone: "Asia/Dhaka" }),
      );

      filter.nextEstimatedPaymentDate = {
        $exists: true,
        $ne: null,
        $lt: bdNow,
      };
    }

    // 15. Lock
    if (lock && lock !== "All") {
      filter.isLocked = lock == "Locked" ? true : false;
    }

    // 16. Lead Source
    if (leadSource && leadSource !== "All") {
      filter.leadSource = leadSource;
    }

    console.log(filter, "count filter");

    const count = await lead.countDocuments(filter);

    res.status(200).json({ count });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

export const updateLeads = async (req, res) => {
  try {
    const { ids } = req.body; // expect an array of lead IDs
    const updateData = req.body.update; // fields to update

    if (!Array.isArray(ids) || ids.length === 0) {
      return res.status(400).json({ message: "No IDs provided" });
    }

    const result = await lead.updateMany(
      { _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } },
      { $set: updateData },
      { runValidators: true },
    );

    if (result.matchedCount === 0) {
      return res.status(404).json({ message: "No leads found" });
    }

    res.json({
      message: `${result.modifiedCount} leads updated successfully`,
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
};

export const updateSingleLead = async (req, res) => {
  try {
    const { id } = req.params;
    const data = req.body;

    const updates = { ...data };

    const leadDoc = await lead.findById(id);
    if (!leadDoc) return res.status(404).json({ message: "Lead not found" });

    const currentUser = updates.lastModifiedBy || "Unknown User";

    // 1. IGNORE LIST (Removed "courses" from ignore list so we can track course changes)
    const ignoredFields = [
      "_id",
      "createdAt",
      "updatedAt",
      "__v",
      "history",
      "note",

      "lastModifiedBy",
      "enrolledAt",
      "sourceFileName",
      "totalPaid",
      "totalDue",
      "paidAmount",
      "paymentDate",
      "refundAmount",
      "discountUnit",
      "originalPrice",
      "leadDiscount",
      "discountedPrice",
      "discountSource",
      "courses", // <--- Handled separately below
    ];

    // ALL Date fields in schema
    const dateFields = [
      "followUpDate",
      "assignDate",
      "nextEstimatedPaymentDate",
      "firstContacted",
      "lastContacted",
      "enrolledAt",
      "orderCompletionDate",
    ];

    // Helper to safely compare dates
    const normalizeDate = (val) => {
      if (!val) return null;
      const d = new Date(val);
      return isNaN(d.getTime()) ? null : d.toISOString().split("T")[0]; // compares YYYY-MM-DD
    };

    // 2. DETECT STANDARD & DATE FIELD CHANGES
    const changedFields = {};
    for (const key in updates) {
      if (ignoredFields.includes(key)) continue;

      const oldValue = leadDoc[key];
      const newValue = updates[key];

      // Robust Date Comparison for ALL date fields
      if (dateFields.includes(key)) {
        const d1 = normalizeDate(oldValue);
        const d2 = normalizeDate(newValue);

        if (d1 !== d2) {
          changedFields[key] = { old: d1 || "Not Set", new: d2 || "Not Set" };
        }
        continue;
      }

      // Standard Field Comparison
      if (newValue !== undefined && oldValue != newValue) {
        changedFields[key] = { old: oldValue, new: newValue };
      }
    }

    // ======================================================
    // 3. DETECT COURSE CHANGES
    // ======================================================
    const courseStoryParts = [];
    if (Array.isArray(updates.courses)) {
      const oldCourses = leadDoc.courses || [];
      const newCourses = updates.courses;

      // Check for added/removed/modified courses
      const oldCourseMap = new Map(
        oldCourses.map((c) => [c.courseName?.trim().toLowerCase(), c]),
      );
      const newCourseMap = new Map(
        newCourses.map((c) => [c.courseName?.trim().toLowerCase(), c]),
      );

      // Added courses
      for (const [name, newC] of newCourseMap.entries()) {
        if (!oldCourseMap.has(name)) {
          courseStoryParts.push(
            `added course "${newC.courseName}" (${newC.courseType || "Not Specified"}, Price: ${newC.originalPrice || 0})`,
          );
        } else {
          // Modified course details
          const oldC = oldCourseMap.get(name);
          const changes = [];
          if (oldC.originalPrice !== newC.originalPrice) {
            changes.push(
              `price: ${oldC.originalPrice || 0} → ${newC.originalPrice || 0}`,
            );
          }
          if (oldC.leadDiscount !== newC.leadDiscount) {
            changes.push(
              `discount: ${oldC.leadDiscount || 0} → ${newC.leadDiscount || 0}`,
            );
          }
          if (oldC.courseType !== newC.courseType) {
            changes.push(`type: "${oldC.courseType}" → "${newC.courseType}"`);
          }
          if (changes.length > 0) {
            courseStoryParts.push(
              `updated course "${newC.courseName}" (${changes.join(", ")})`,
            );
          }
        }
      }

      // Removed courses
      for (const [name, oldC] of oldCourseMap.entries()) {
        if (!newCourseMap.has(name)) {
          courseStoryParts.push(`removed course "${oldC.courseName}"`);
        }
      }
    }

    // ======================================================
    // 4. STORY FRAGMENTS ACCUMULATOR
    // ======================================================
    const storyParts = [];
    const handledKeys = new Set();

    // SCENARIO A: ENROLLMENT
    if (changedFields["leadStatus"] && updates.leadStatus === "Enrolled") {
      const firstCourse = updates.courses?.[0] || leadDoc.courses?.[0];
      const price = updates.discountedPrice || firstCourse?.originalPrice || 0;
      const paid = Number(updates.paidAmount) || 0;
      const due = updates.nextEstimatedPaymentDate
        ? normalizeDate(updates.nextEstimatedPaymentDate)
        : "N/A";

      storyParts.push(
        `enrolled the student (Price: ${price}, Paid: ${paid}, Next Due: ${due})`,
      );

      const enrollmentFields = [
        "leadStatus",
        "originalPrice",
        "discountedPrice",
        "leadDiscount",
        "discountSource",
        "nextEstimatedPaymentDate",
        "enrolledAt",
        "discountUnit",
        "discountPercent",
      ];
      enrollmentFields.forEach((k) => handledKeys.add(k));
    }

    // SCENARIO B: REFUND
    else if (changedFields["leadStatus"] && updates.leadStatus === "Refunded") {
      const refAmt = updates.refundAmount || 0;
      storyParts.push(
        `marked lead as Refunded and processed refund of ${refAmt}`,
      );
      handledKeys.add("leadStatus");
      handledKeys.add("refundAmount");
    }

    // SCENARIO C: PAYMENT ONLY
    const incomingPayment = Number(updates.paidAmount);
    if (incomingPayment > 0 && updates.leadStatus !== "Enrolled") {
      storyParts.push(`received a payment of ${incomingPayment}`);
    }

    // SCENARIO D: STATUS + FOLLOW UP
    if (changedFields["leadStatus"] && changedFields["followUpDate"]) {
      const newStatus = changedFields["leadStatus"].new;
      const newDate = changedFields["followUpDate"].new;
      const oldDate = changedFields["followUpDate"].old;

      if (newDate && newDate !== "Not Set") {
        storyParts.push(
          `changed status to "${newStatus}" and set follow-up for ${newDate}`,
        );
      } else if (oldDate) {
        storyParts.push(
          `changed status to "${newStatus}" and cleared follow-up date`,
        );
      } else {
        storyParts.push(`changed status to "${newStatus}"`);
      }

      handledKeys.add("leadStatus");
      handledKeys.add("followUpDate");
    }

    // Add Course changes into story
    if (courseStoryParts.length > 0) {
      storyParts.push(...courseStoryParts);
    }

    // SCENARIO E: LEFTOVERS
    for (const key in changedFields) {
      if (handledKeys.has(key)) continue;

      const { old: oldVal, new: newVal } = changedFields[key];
      const readableKey = key.replace(/([A-Z])/g, " $1").trim();

      if (!newVal || newVal === "Not Set") {
        if (oldVal && oldVal !== "Not Set") {
          storyParts.push(`cleared ${readableKey}`);
        }
      } else if (!oldVal || oldVal === "Not Set") {
        storyParts.push(`set ${readableKey} to "${newVal}"`);
      } else {
        storyParts.push(
          `changed ${readableKey} from "${oldVal}" to "${newVal}"`,
        );
      }
    }

    // ======================================================
    // 5. GENERATE THE SINGLE NOTE
    // ======================================================
    if (storyParts.length > 0) {
      const finalMessage = `${storyParts.join(".\n\n")}.`;
      leadDoc.note.push({
        text: finalMessage,
        by: currentUser,
      });
    }

    // ======================================================
    // 6. APPLY UPDATES TO DB
    // ======================================================
    for (const key in updates) {
      if (key === "note" || key === "paidAmount") continue;
      leadDoc[key] = updates[key];
    }

    if (incomingPayment > 0) {
      const isFirstPayment =
        !Array.isArray(leadDoc.history) || leadDoc.history.length === 0;

      const txDate =
        isFirstPayment && updates.orderCompletionDate
          ? new Date(updates.orderCompletionDate)
          : new Date();

      const paymentEntry = {
        paidAmount: incomingPayment,
        date: txDate,
      };

      leadDoc.totalPaid = (leadDoc.totalPaid || 0) + incomingPayment;
      leadDoc.history.push(paymentEntry);
    }

    if (updates.note && updates.note.length > 0) {
      const manualNotes = updates.note.map((n) => ({
        text: typeof n === "string" ? n : n.text,
        by: currentUser,
      }));
      leadDoc.note.push(...manualNotes);
    }

    const savedLead = await leadDoc.save();

    if (
      changedFields["lastContacted"] &&
      updates.lastContacted &&
      changedFields["lastContacted"].new !== "Not Set"
    ) {
      const agentEmail = updates.assignTo || leadDoc.assignTo;

      if (agentEmail) {
        await CallLog.create({
          leadId: leadDoc._id,
          agentEmail: agentEmail,
          leadStatus: updates.leadStatus || leadDoc.leadStatus || "Unknown",
          calledAt: new Date(updates.lastContacted),
        });
      }
    }

    res.json(savedLead);
  } catch (e) {
    console.error("Update Lead Error:", e);
    res.status(500).json({ message: e.message });
  }
};

export const deleteCoursePaymentHistory = async (req, res) => {
  try {
    const { id, paymentId } = req.params;
    const { deletedBy, reason } = req.body || {};

    const leadDoc = await lead.findById(id);
    if (!leadDoc) {
      return res.status(404).json({ message: "Lead not found" });
    }

    let targetCourse = null;
    let paymentIndex = -1;

    for (const course of leadDoc.courses) {
      const idx = course.history.findIndex((h) => h._id.toString() === paymentId);
      if (idx !== -1) {
        targetCourse = course;
        paymentIndex = idx;
        break;
      }
    }

    if (!targetCourse || paymentIndex === -1) {
      return res.status(404).json({ message: "Payment history record not found" });
    }

    const removedPayment = targetCourse.history[paymentIndex];
    const removedAmount = Number(removedPayment.paidAmount || 0);
    const removedDate = removedPayment.date
      ? new Date(removedPayment.date).toISOString().split("T")[0]
      : "N/A";

    // 1. Remove the payment entry
    targetCourse.history.splice(paymentIndex, 1);

    // 2. Recalculate course totalPaid & totalDue
    const newCoursePaid = targetCourse.history.reduce(
      (sum, h) => sum + Number(h.paidAmount || 0),
      0
    );
    const courseNetPrice = Math.max(
      0,
      Number(targetCourse.originalPrice || 0) - Number(targetCourse.leadDiscount || 0)
    );
    targetCourse.totalPaid = newCoursePaid;
    targetCourse.totalDue = Math.max(0, courseNetPrice - newCoursePaid);

    // 3. Recalculate overall lead totals
    leadDoc.totalPaid = leadDoc.courses.reduce(
      (sum, c) => sum + Number(c.totalPaid || 0),
      0
    );
    leadDoc.totalDue = leadDoc.courses.reduce(
      (sum, c) => sum + Number(c.totalDue || 0),
      0
    );

    // 4. Keep legacy top-level leadDoc.history in sync if a matching entry exists
    if (Array.isArray(leadDoc.history) && leadDoc.history.length > 0) {
      const topIdx = leadDoc.history.findIndex(
        (h) =>
          Number(h.paidAmount) === removedAmount &&
          h.date &&
          new Date(h.date).toISOString().split("T")[0] === removedDate
      );
      if (topIdx !== -1) {
        leadDoc.history.splice(topIdx, 1);
      }
    }

    // 5. Log automatic audit note (matching updateSingleLead style + updated Due)
    const reasonText = reason?.trim() ? `\nReason: ${reason.trim()}` : "";

    leadDoc.note.push({
      text: `removed payment of ৳${removedAmount} from "${targetCourse.courseName}" (Payment Date: ${removedDate}, Paid: ৳${targetCourse.totalPaid}, Course Due: ৳${targetCourse.totalDue}, Total Due: ৳${leadDoc.totalDue}).${reasonText}`,
      by: deletedBy || "Unknown User",
    });

    leadDoc.lastModifiedBy = deletedBy || leadDoc.lastModifiedBy;

    const updatedLead = await leadDoc.save();
    res.json(updatedLead);
  } catch (e) {
    console.error("Delete Payment History Error:", e);
    res.status(500).json({ message: e.message });
  }
};
function getDateRange(type, mode = "assign", tz = "Asia/Dhaka") {
  const now = new Date();

  // Dhaka is UTC+6 (21,600,000 milliseconds)
  const dhakaOffset = 6 * 60 * 60 * 1000;

  // Convert current UTC time to a local Dhaka milliseconds timestamp
  const localNowMs = now.getTime() + dhakaOffset;
  const localNow = new Date(localNowMs);

  let start, end;

  // Helper to convert a Dhaka local Date back to a standard UTC Date for Mongo queries
  const toUTCDate = (localDate) => {
    return new Date(localDate.getTime() - dhakaOffset);
  };

  // ------------------------
  // Assign Date filters
  // ------------------------
  if (type === "Today") {
    const localStart = new Date(localNow);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localNow);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "This Week") {
    const day = localNow.getUTCDay(); // 0=Sunday … 6=Saturday
    const diff = (day + 1) % 7; // Saturday = 0
    const localStart = new Date(localNow);
    localStart.setUTCDate(localNow.getUTCDate() - diff);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localStart);
    localEnd.setUTCDate(localStart.getUTCDate() + 6); // Friday
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "This Month") {
    const localStart = new Date(
      localNow.getUTCFullYear(),
      localNow.getUTCMonth(),
      1,
    );
    start = toUTCDate(localStart);

    const localEnd = new Date(
      localNow.getUTCFullYear(),
      localNow.getUTCMonth() + 1,
      0,
    );
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "This Year") {
    if (mode === "assign") {
      const localStart = new Date(localNow.getUTCFullYear(), 0, 1);
      start = toUTCDate(localStart);
    } else {
      const localStart = new Date(localNow);
      localStart.setUTCHours(0, 0, 0, 0);
      start = toUTCDate(localStart);
    }
    const localEnd = new Date(localNow.getUTCFullYear(), 11, 31);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  // ------------------------
  // Follow-up filters
  // ------------------------
  if (type === "Next 3 Days") {
    const localStart = new Date(localNow);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localStart);
    localEnd.setUTCDate(localStart.getUTCDate() + 3);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "Next 7 Days") {
    const localStart = new Date(localNow);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localStart);
    localEnd.setUTCDate(localStart.getUTCDate() + 7);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "Next 30 Days") {
    const localStart = new Date(localNow);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localStart);
    localEnd.setUTCDate(localStart.getUTCDate() + 30);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  // ------------------------
  // LAST ranges
  // ------------------------
  if (type === "Last 3 Days") {
    const localStart = new Date(localNow);
    localStart.setUTCDate(localNow.getUTCDate() - 3);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localNow);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "Last 7 Days") {
    const localStart = new Date(localNow);
    localStart.setUTCDate(localNow.getUTCDate() - 7);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localNow);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type === "Last 30 Days") {
    const localStart = new Date(localNow);
    localStart.setUTCDate(localNow.getUTCDate() - 30);
    localStart.setUTCHours(0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(localNow);
    localEnd.setUTCHours(23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  // ------------------------
  // Custom single date (dd/mm/yyyy OR yyyy-mm-dd)
  // ------------------------
  if (type.includes("/")) {
    const [dd, mm, yyyy] = type.split("/");
    const localStart = new Date(yyyy, mm - 1, dd, 0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(yyyy, mm - 1, dd, 23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  if (type.includes("-")) {
    const [yyyy, mm, dd] = type.split("-");
    const localStart = new Date(yyyy, mm - 1, dd, 0, 0, 0, 0);
    start = toUTCDate(localStart);

    const localEnd = new Date(yyyy, mm - 1, dd, 23, 59, 59, 999);
    end = toUTCDate(localEnd);
  }

  return { start, end };
}

const cleanEmail = (raw) => {
  if (!raw) return null;
  const m = String(raw).match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  return m ? m[0].toLowerCase().trim() : null;
};

const phoneEndings = (raw) => {
  // robust endings for international: last 10/9/8 of digits (drop leading 00 / 0)
  const digits = String(raw ?? "")
    .replace(/\D+/g, "")
    .replace(/^00/, "");
  const drop0 = digits.replace(/^0+/, "");
  const out = new Set();
  for (const s of [digits, drop0]) {
    if (s.length >= 10) out.add(s.slice(-10));
    if (s.length >= 9) out.add(s.slice(-9));
    if (s.length >= 8) out.add(s.slice(-8));
  }
  return [...out];
};

export const markJoinedFromAttendance = async (req, res) => {
  try {
    let rows = req.body;
    console.log("hit");
    console.log(req.body);
    if (!Array.isArray(rows)) rows = [rows];

    // collect unique identifiers
    const emails = new Set();
    const endings = new Set();

    for (const r of rows) {
      const em = cleanEmail(r?.email);
      if (em) emails.add(em);
      for (const e of phoneEndings(r?.phone)) endings.add(e);
    }

    if (!emails.size && !endings.size) {
      return res.json({
        matchedCandidates: 0,
        updated: 0,
        reason: "No valid email/phone found",
      });
    }

    const BULK_STATUS = "Joined on seminar";
    const now = new Date();
    const updatedIds = new Set();
    const touched = [];

    // 1) emails: update only the LATEST per email
    for (const em of emails) {
      const latest = await lead
        .findOne({ email: em })
        .sort({ createdAt: -1, _id: -1 })
        .select("_id leadStatus")
        .lean();
      if (!latest) continue;
      if (
        latest.leadStatus !== BULK_STATUS &&
        !updatedIds.has(String(latest._id))
      ) {
        await lead.updateOne(
          { _id: latest._id },
          {
            $set: { leadStatus: BULK_STATUS, lastContacted: now },
            $push: {
              note: {
                text: `Auto-marked as "Joined on seminar" from attendance (${em})`,
                createdAt: now,
              },
            },
          },
        );
        updatedIds.add(String(latest._id));
        touched.push({ by: "email", key: em, id: String(latest._id) });
      }
    }

    // 2) phones (endings): update only the LATEST per ending
    for (const end of endings) {
      const latest = await lead
        .findOne({ phone: { $regex: new RegExp(`${end}$`) } })
        .sort({ createdAt: -1, _id: -1 })
        .select("_id leadStatus")
        .lean();
      if (!latest) continue;
      if (
        latest.leadStatus !== BULK_STATUS &&
        !updatedIds.has(String(latest._id))
      ) {
        await lead.updateOne(
          { _id: latest._id },
          {
            $set: { leadStatus: BULK_STATUS, lastContacted: now },
            $push: {
              note: {
                text: `Auto-marked as "Joined on seminar" from attendance (phone *${end})`,
                createdAt: now,
              },
            },
          },
        );
        updatedIds.add(String(latest._id));
        touched.push({ by: "phone", key: end, id: String(latest._id) });
      }
    }

    console.log([emails, endings]);

    return res.json({
      matchedCandidates: emails.size + endings.size,
      updated: updatedIds.size,
      touched: touched.slice(0, 10), // sample for quick debug
    });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
};

export const deleteLeads = async (req, res) => {
  try {
    // Expect: { ids: ["64f...", "650...", ...] }
    const { ids } = req.body;

    console.log(ids);

    if (!Array.isArray(ids) || ids.length === 0) {
      return res
        .status(400)
        .json({ error: "ids (non-empty array) is required" });
    }

    // Deduplicate + validate ObjectIds
    const uniqueIds = [...new Set(ids.map(String))];
    const validIds = uniqueIds.filter(mongoose.isValidObjectId);
    const invalidIds = uniqueIds.filter((id) => !mongoose.isValidObjectId(id));

    console.log(validIds, "validids");

    if (validIds.length === 0) {
      return res
        .status(400)
        .json({ error: "No valid MongoDB ObjectIds provided", invalidIds });
    }

    // Perform deletion
    const result = await lead.deleteMany({ _id: { $in: validIds } });

    return res.json({
      ok: true,
      requested: uniqueIds.length,
      attempted: validIds.length,
      deletedCount: result.deletedCount || 0,
      invalidIds,
    });
  } catch (error) {
    console.error("deleteLeads error:", error);
    return res.status(500).json({ error: error.message });
  }
};

export const handleOrderCreatedWebhook = (req, res) => {
  // Print the incoming request body to your terminal
  console.log("Webhook Payload Received:", req.body);

  // Send a 200 OK response back to WooCommerce immediately
  return res.sendStatus(200);
};
