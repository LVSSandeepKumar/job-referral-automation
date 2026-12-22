import "dotenv/config";
import { chromium } from "playwright";
import type { Page } from "playwright";
import crypto from "crypto";
import path from "path";
import { pool } from "./db.js";

const experience = process.env.TOTAL_EXPERIENCE || "2";

const excludedTitles = [
  ".net",
  "java ",
  "python",
  "intern",
  "designer",
  "sap",
  "odoo",
  "consultant",
  "crm",
  "dotnet",
  "dot net",
  "php",
  "wordpress",
  "word press",
  "laravel",
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const randomDelay = (min = 4000, max = 8000) => sleep(min + Math.random() * (max - min));

function hashJob(company: string, title: string, url: string): string {
  return crypto.createHash("sha256").update(`${company}|${title}|${url}`).digest("hex").slice(0, 24);
}

const INSERT_QUERY = `
  INSERT INTO jobs (job_hash, title, company, company_domain, location, url, description, posted_at, status)
  VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), 'scraped')
  ON CONFLICT (job_hash) DO NOTHING
`;

function stripHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6])>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
}

// ============================================================================
// 1. NAUKRI SCRAPER (Paginates Search + Opens Each New Job for Full JD)
// ============================================================================
async function scrapeNaukri(page: Page, rawLocation: string) {
  console.log("[Naukri] Starting multi-page job fetch...");
  const naukriQuery = "Full Stack Developer Backend Developer MERN Stack Developer Node";
  const naukriLoc = "India";
  const cleanQuery = naukriQuery.replace(/"/g, "").trim().toLowerCase().replace(/\s+/g, "-");
  const cleanLoc = naukriLoc.replace(/"/g, "").trim().toLowerCase().replace(/\s+/g, "-");

  const excludedCompanies = ["accenture"];
  const MAX_PAGES = 25; // Safety cap (25 pages * 20 jobs = 500 jobs max)
  let totalPages = 1;
  let totalSaved = 0;

  for (let pageNo = 1; pageNo <= totalPages && pageNo <= MAX_PAGES; pageNo++) {
    const pageSuffix = pageNo === 1 ? "" : `-${pageNo}`;
    const searchUrl = `https://www.naukri.com/${cleanQuery}-jobs-in-${cleanLoc}${pageSuffix}?jobAge=3&experience=${experience}&functionAreaIdGid=5`;

    try {
      const apiResponsePromise = page.waitForResponse(
        (res) => res.url().includes("/jobapi/v3/search") && res.status() === 200,
        { timeout: 25000 },
      );

      await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
      const apiResponse = await apiResponsePromise;
      const payload = await apiResponse.json();

      if (pageNo === 1 && payload?.noOfJobs) {
        totalPages = Math.ceil(Number(payload.noOfJobs) / 20);
        console.log(`[Naukri] Total matching jobs reported: ${payload.noOfJobs} (~${totalPages} pages)`);
      }

      const jobDetails = payload?.jobDetails || [];
      if (jobDetails.length === 0) {
        console.log(`[Naukri] No more jobs returned on page ${pageNo}. Stopping pagination.`);
        break;
      }

      const filteredJobs = jobDetails
        .filter((jd: any) => !excludedTitles.some((tech) => (jd.title || "").toLowerCase().includes(tech)))
        .filter((jd: any) => !excludedCompanies.some((tech) => (jd.companyName || "").toLowerCase().includes(tech)));

      console.log(
        `[Naukri] Page ${pageNo}/${Math.min(totalPages, MAX_PAGES)}: ${filteredJobs.length}/${jobDetails.length} jobs passed filter`,
      );

      for (const job of filteredJobs) {
        const title = job.title || "Unknown Role";
        const company = job.companyName || "Unknown";
        const jdUrl = job.jdURL ? `https://www.naukri.com${job.jdURL}` : "";
        if (!jdUrl) continue;

        const job_hash = hashJob(company, title, jdUrl);

        // Skip visiting the detail page if this job is already in PostgreSQL
        const existing = await pool.query(`SELECT 1 FROM jobs WHERE job_hash = $1 LIMIT 1`, [job_hash]);
        if (existing.rowCount && existing.rowCount > 0) {
          continue;
        }

        const domain = `${company.toLowerCase().replace(/[^a-z0-9]/g, "")}.com`;
        const locObj = (job.placeholders || []).find((p: any) => p.type === "location");
        const expObj = (job.placeholders || []).find((p: any) => p.type === "experience");
        const jobLocation = locObj?.label || rawLocation;

        // Default fallback snippet from search response
        let fullJdText = stripHtml(job.jobDescription || "");
        let skillsText = job.tagsAndSkills || "N/A";

        // Open individual job page to intercept the complete un-truncated description
        try {
          const detailApiPromise = page.waitForResponse(
            (res) =>
              (res.url().includes("/jobapi/v4/job/") || res.url().includes("/jobapi/v3/job/")) && res.status() === 200,
            { timeout: 15000 },
          );

          await page.goto(jdUrl, { waitUntil: "domcontentloaded", timeout: 20000 });
          const detailRes = await detailApiPromise;
          const detailPayload = await detailRes.json();
          const detailData = detailPayload?.jobDetails;

          if (detailData?.description) {
            fullJdText = stripHtml(detailData.description);
          }
          if (detailData?.keySkills?.other?.length || detailData?.keySkills?.preferred?.length) {
            const preferred = (detailData.keySkills.preferred || []).map((s: any) => s.label);
            const other = (detailData.keySkills.other || []).map((s: any) => s.label);
            skillsText = [...preferred, ...other].join(", ") || skillsText;
          }

          await randomDelay(2500, 5000);
        } catch {
          // Fallback to DOM text if API intercept missed (e.g., cached or alternate layout)
          const domDesc = await page
            .locator(".styles_JDC__dang-inner-html__h0K4t, .job-desc")
            .first()
            .innerText()
            .catch(() => "");
          if (domDesc.trim().length > fullJdText.length) {
            fullJdText = domDesc.trim();
          }
        }

        const description = [
          `Experience: ${expObj?.label || "Not specified"}`,
          `Skills: ${skillsText}`,
          `Full Job Description:\n${fullJdText}`,
        ].join("\n");

        const res = await pool.query(INSERT_QUERY, [
          job_hash,
          title,
          company,
          domain,
          jobLocation,
          jdUrl,
          description.slice(0, 20000),
        ]);

        if (res.rowCount && res.rowCount > 0) {
          totalSaved++;
          console.log(`[Naukri] Saved full JD (${fullJdText.length} chars): ${title} @ ${company}`);
        }
      }

      if (pageNo < totalPages && pageNo < MAX_PAGES) {
        await randomDelay(4000, 7500);
      }
    } catch (err) {
      console.warn(`[Naukri] Stopped at page ${pageNo}:`, (err as Error).message);
      break;
    }
  }

  console.log(`[Naukri] Finished. Total new jobs saved: ${totalSaved}`);
}

// // ============================================================================
// // 2. LINKEDIN SCRAPER (Isolated Tab - Past 3 Days via f_TPR=r259200)
// // ============================================================================
// async function scrapeLinkedIn(page: Page, rawQuery: string, rawLocation: string) {
//   console.log("[LinkedIn] Starting job fetch in dedicated tab...");
//   const keywords = encodeURIComponent(rawQuery.replace(/"/g, "").trim());
//   const location = encodeURIComponent(rawLocation.replace(/"/g, "").trim());
//   const searchUrl = `https://www.linkedin.com/jobs/search/?keywords=${keywords}&location=${location}&f_TPR=r259200`;

//   try {
//     await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
//     await randomDelay(6000, 10000);

//     if (page.url().includes("/login") || page.url().includes("/authwall")) {
//       console.error("[LinkedIn] Session expired! Re-run login script.");
//       return;
//     }

//     const jobLinks = await page.$$eval('a[href*="/jobs/view/"]', (anchors) => [
//       ...new Set(anchors.map((a) => (a as HTMLAnchorElement).href.split("?")[0])),
//     ]);
//     console.log(`[LinkedIn] Found ${jobLinks.length} candidate jobs`);

//     for (const url of jobLinks.slice(0, 15)) {
//       try {
//         await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
//         await randomDelay(6000, 12000);

//         const title = (await page.locator("h1").first().textContent())?.trim() || "Unknown Role";
//         const company =
//           (
//             await page
//               .locator(".job-details-jobs-unified-top-card__company-name, .topcard__org-name-link")
//               .first()
//               .textContent()
//           )?.trim() || "Unknown";
//         const description =
//           (await page.locator("#job-details, .jobs-description__content").first().innerText())?.slice(0, 6000) || "";

//         const domain = `${company.toLowerCase().replace(/[^a-z0-9]/g, "")}.com`;
//         const job_hash = hashJob(company, title, url);

//         await pool.query(INSERT_QUERY, [
//           job_hash,
//           title,
//           company,
//           domain,
//           rawLocation.replace(/"/g, ""),
//           url,
//           description,
//         ]);
//         console.log(`[LinkedIn] Saved: ${title} @ ${company}`);
//       } catch (err) {
//         console.warn(`[LinkedIn] Skipped ${url}:`, (err as Error).message);
//       }
//     }
//   } catch (err) {
//     console.warn("[LinkedIn] Search failed:", (err as Error).message);
//   }
// }

// ============================================================================
// 3. GOOGLE ATS BOARDS SCRAPER (Greenhouse, Lever, Ashby)
// ============================================================================

// ============================================================================
// 2. LINKEDIN SCRAPER (Split-Pane Click + Safe 2-Page Pagination)
// ============================================================================
async function scrapeLinkedIn(page: Page, rawLocation: string) {
  console.log("[LinkedIn] Starting split-pane job fetch...");
  const keywords = encodeURIComponent("MERN Full Stack Developer");
  const location = encodeURIComponent("India");

  const excludedCompanies = ["accenture"];
  const MAX_LINKEDIN_PAGES = 2; // 25 jobs/page -> 50 jobs max per day (safe account limit)
  let totalSaved = 0;

  for (let pageIdx = 0; pageIdx < MAX_LINKEDIN_PAGES; pageIdx++) {
    const startOffset = pageIdx * 25;
    // f_TPR=r259200 = Past 3 days | f_E=2%2C3 = Entry & Associate (1-3 yrs exp)
    const searchUrl = `https://www.linkedin.com/jobs/search/?keywords=${keywords}&location=${location}&f_TPR=r259200&f_E=2%2C3&start=${startOffset}`;

    try {
      await page.goto(searchUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
      await randomDelay(5000, 8000);

      if (page.url().includes("/login") || page.url().includes("/authwall") || page.url().includes("/checkpoint")) {
        console.error("[LinkedIn] Session expired or security checkpoint hit! Re-run login script.");
        return;
      }

      // Scroll the left-hand results list slowly so all 25 lazy-loaded cards render
      const listContainer = page.locator(".jobs-search-results-list, .scaffold-layout__list").first();
      for (let s = 0; s < 5; s++) {
        await listContainer.evaluate((el) => el.scrollBy(0, 600)).catch(() => {});
        await sleep(800);
      }

      const cards = page.locator("li[data-occludable-job-id], .job-card-container");
      const cardCount = await cards.count();
      console.log(`[LinkedIn] Page ${pageIdx + 1}/${MAX_LINKEDIN_PAGES}: Rendered ${cardCount} job cards`);

      if (cardCount === 0) break;

      for (let i = 0; i < cardCount; i++) {
        const card = cards.nth(i);

        try {
          const cardTitle =
            (await card.locator(".job-card-list__title, a[href*='/jobs/view/']").first().textContent())?.trim() || "";
          const cardCompany =
            (
              await card
                .locator(".job-card-container__primary-description, .artdeco-entity-lockup__subtitle")
                .first()
                .textContent()
            )?.trim() || "";

          // Pre-filter before clicking so we don't waste clicks on irrelevant roles
          if (
            excludedTitles.some((t) => cardTitle.toLowerCase().includes(t)) ||
            excludedCompanies.some((c) => cardCompany.toLowerCase().includes(c))
          ) {
            continue;
          }

          // Click card to load details in the right-hand pane
          await card.scrollIntoViewIfNeeded();
          await card.click();
          await randomDelay(3000, 6000);

          const title =
            (await page.locator(".job-details-jobs-unified-top-card__job-title, h1").first().textContent())?.trim() ||
            cardTitle ||
            "Unknown Role";
          const company =
            (await page.locator(".job-details-jobs-unified-top-card__company-name").first().textContent())?.trim() ||
            cardCompany ||
            "Unknown";

          // Extract clean canonical job URL from the right pane header link
          const rawHref =
            (await page
              .locator(".job-details-jobs-unified-top-card__job-title a, a[href*='/jobs/view/']")
              .first()
              .getAttribute("href")) || "";
          const jobUrl = rawHref.startsWith("http")
            ? rawHref.split("?")[0]
            : rawHref
              ? `https://www.linkedin.com${rawHref.split("?")[0]}`
              : searchUrl;

          const job_hash = hashJob(company, title, jobUrl);

          // Skip DB write if already saved
          const existing = await pool.query(`SELECT 1 FROM jobs WHERE job_hash = $1 LIMIT 1`, [job_hash]);
          if (existing.rowCount && existing.rowCount > 0) continue;

          const description =
            (await page.locator("#job-details, .jobs-description__content").first().innerText())
              ?.trim()
              .slice(0, 20000) || "";

          const domain = `${company.toLowerCase().replace(/[^a-z0-9]/g, "")}.com`;

          const res = await pool.query(INSERT_QUERY, [
            job_hash,
            title,
            company,
            domain,
            rawLocation.replace(/"/g, ""),
            jobUrl,
            description,
          ]);

          if (res.rowCount && res.rowCount > 0) {
            totalSaved++;
            console.log(`[LinkedIn] Saved: ${title} @ ${company}`);
          }
        } catch (cardErr) {
          // Single card failed; continue cleanly to next card
          continue;
        }
      }

      if (pageIdx + 1 < MAX_LINKEDIN_PAGES) {
        await randomDelay(6000, 10000);
      }
    } catch (err) {
      console.warn(`[LinkedIn] Stopped at page ${pageIdx + 1}:`, (err as Error).message);
      break;
    }
  }

  console.log(`[LinkedIn] Finished. Total new jobs saved: ${totalSaved}`);
}

async function scrapeAtsBoards(page: Page, query: string, location: string) {
  console.log("[ATS] Starting Google ATS board fetch...");
  const atsSites = ["site:boards.greenhouse.io", "site:jobs.lever.co", "site:jobs.ashbyhq.com"];

  for (const site of atsSites) {
    try {
      const searchUrl = `https://www.google.com/search?q=${encodeURIComponent(
        `${site} ${query} ${location}`,
      )}&tbs=qdr:w&num=20`;

      await page.goto(searchUrl, { waitUntil: "domcontentloaded" });
      await randomDelay(5000, 9000);

      const links = await page.$$eval("a", (anchors) =>
        anchors
          .map((a) => a.href)
          .filter(
            (href) =>
              (href.includes("boards.greenhouse.io/") ||
                href.includes("jobs.lever.co/") ||
                href.includes("jobs.ashbyhq.com/")) &&
              !href.includes("google.com"),
          ),
      );

      const uniqueLinks = [...new Set(links)];
      console.log(`[ATS] Found ${uniqueLinks.length} candidate links on ${site}`);

      for (const url of uniqueLinks) {
        try {
          await page.goto(url, { waitUntil: "domcontentloaded", timeout: 25000 });
          await randomDelay(4000, 8000);

          const title = (await page.locator("h1").first().textContent())?.trim() || "Unknown Role";
          const bodyText = (await page.locator("body").innerText()).slice(0, 6000);

          const urlParts = new URL(url).pathname.split("/").filter(Boolean);
          const companySlug = urlParts[0] || "Unknown";
          const company = companySlug.charAt(0).toUpperCase() + companySlug.slice(1);
          const company_domain = `${companySlug.toLowerCase().replace(/[^a-z0-9]/g, "")}.com`;

          const job_hash = hashJob(company, title, url);
          await pool.query(INSERT_QUERY, [
            job_hash,
            title,
            company,
            company_domain,
            location.replace(/"/g, ""),
            url,
            bodyText,
          ]);
          console.log(`[ATS] Saved: ${title} @ ${company}`);
        } catch (err) {
          console.warn(`[ATS] Skipped ${url}:`, (err as Error).message);
        }
      }
    } catch (err) {
      console.warn(`[ATS] Failed on ${site}:`, (err as Error).message);
    }
  }
}

// ============================================================================
// MAIN EXPORTED ENTRYPOINT
// ============================================================================
export async function scrapeRecentJobs() {
  console.log("[Scraper] Starting 3-day multi-platform job fetch...");
  const userDataDir = path.resolve("./browser-profile");

  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: "chrome",
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--disable-blink-features=AutomationControlled"],
  });

  try {
    const query = process.env.SEARCH_QUERY || '"MERN Stack Developer"';
    const location = process.env.SEARCH_LOCATION || '"India"';

    // Tab 1: Naukri
    const naukriPage = context.pages()[0] || (await context.newPage());
    await scrapeNaukri(naukriPage, location);

    // Open LinkedIn tab BEFORE closing Naukri tab so Chrome doesn't exit
    const linkedinPage = await context.newPage();
    await naukriPage.close();
    await scrapeLinkedIn(linkedinPage, location);

    // Open ATS tab BEFORE closing LinkedIn tab
    const atsPage = await context.newPage();
    await linkedinPage.close();

    // Format the query and location
    const atsQuery = query?.split("OR")[0] || "MERN Stack Developer"; 
    const atsLocation = location?.split("OR")[0] || "Hyderabad";

    await scrapeAtsBoards(atsPage,atsQuery, atsLocation);
    await atsPage.close();
  } catch (err) {
    console.error("[Scraper] Unexpected error during scrape cycle:", (err as Error).message);
  } finally {
    await context.close().catch(() => {});
    console.log("[Scraper] Completed all sources and closed browser.");
  }
}
