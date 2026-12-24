import mongoose from "mongoose";
import fs from "fs";
import Lead from "../models/lead.js";
import "dotenv/config";

const MONGO_URI = process.env.MONGODB_URI;
const OUTPUT_FILE = "./leads_notes.json";

async function extractNotes() {
  await mongoose.connect(MONGO_URI);
  console.log("Connected to MongoDB...");

  const stream = fs.createWriteStream(OUTPUT_FILE, { encoding: "utf8" });
  stream.write("[\n");

  const cursor = Lead.find({})
    .select({ _id: 1, note: 1 })
    .lean()
    .cursor();

  let count = 0;
  let first = true;

  for await (const doc of cursor) {
    const entry = {
      leadId: String(doc._id),
      note: doc.note || [],
    };

    stream.write((first ? "" : ",\n") + JSON.stringify(entry));
    first = false;
    count++;

    if (count % 2000 === 0) {
      console.log(`Extracted ${count} leads...`);
    }
  }

  stream.write("\n]\n");

  await new Promise((resolve, reject) => {
    stream.end(resolve);
    stream.on("error", reject);
  });

  console.log(`Done! Total leads extracted: ${count}`);
  console.log(`Saved to: ${OUTPUT_FILE}`);

  await mongoose.disconnect();
}

extractNotes().catch((err) => {
  console.error("Failed:", err);
  process.exit(1);
});