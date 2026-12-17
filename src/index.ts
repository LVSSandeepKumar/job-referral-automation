import "dotenv/config";
import cron from "node-cron";
import { initDb } from "./db.js";
import { findRecruiters } from "./finder.js";
import { processOutreachQueue } from "./outreach.js";
import { rankNewJobs } from "./ranker.js";
import { scrapeRecentJobs } from "./scraper.js";

async function runFullCycle() {
  console.log("=== Starting Automated Job & Referral Cycle ===");
  await scrapeRecentJobs();
  await rankNewJobs();
  await findRecruiters();
  await processOutreachQueue();
  console.log("=== Cycle Complete ===");
}

(async () => {
  await initDb();
  await runFullCycle();

  // Schedule: Scrape & Rank every morning at 08:30 AM
  // Schedule: Scrape & Rank every morning at 12:00 AM
  cron.schedule("45 9 * * *", async () => {
    await scrapeRecentJobs();
    await rankNewJobs();
  });

  // Schedule: Find Recruiters & Send Outreach/Follow-ups once at 9:45 AM daily
  cron.schedule("45 9 * * *", async () => {
    await findRecruiters();
    await processOutreachQueue();
  });
})();
