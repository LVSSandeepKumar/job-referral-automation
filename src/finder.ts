import "dotenv/config";
import { validate } from "deep-email-validator";
import dns from "dns/promises";
import path from "path";
import { chromium } from "playwright";
import type { JobRecord } from "./db.js";
import { pool } from "./db.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function normalizeCompany(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

async function hasValidMx(domain: string): Promise<boolean> {
  try {
    const records = await dns.resolveMx(domain);
    return Array.isArray(records) && records.length > 0;
  } catch {
    return false;
  }
}

async function verifyEmailSmtp(email: string): Promise<boolean> {
  try {
    const res = await validate({
      email,
      validateRegex: true,
      validateMx: true,
      validateTypo: false,
      validateDisposable: true,
      validateSMTP: true,
    });
    return res.valid;
  } catch {
    return false;
  }
}

// ============================================================================
// RESOLVE CANDIDATE DOMAINS WITH VALID MX RECORDS
// ============================================================================
async function resolveCompanyDomains(companyName: string, savedDomain?: string | null): Promise<string[]> {
  const fullSlug = companyName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const shortSlug = companyName
    .toLowerCase()
    .replace(
      /\b(technologies|technology|solutions|services|systems|software|pvt|ltd|limited|private|india|inc|corp|llp|group|labs|tech)\b/g,
      "",
    )
    .replace(/[^a-z0-9]/g, "");

  const slugs = [...new Set([shortSlug, fullSlug].filter(Boolean))];
  const tlds = ["com", "in", "io", "co.in", "ai"];

  const rawDomains = new Set<string>();
  if (savedDomain) rawDomains.add(savedDomain.toLowerCase());

  for (const slug of slugs) {
    for (const tld of tlds) {
      rawDomains.add(`${slug}.${tld}`);
    }
  }

  const validDomains: string[] = [];
  for (const domain of rawDomains) {
    if (await hasValidMx(domain)) {
      validDomains.push(domain);
    }
  }

  return validDomains;
}

// ============================================================================
// EMAIL PERMUTATION PREDICTOR
// ============================================================================
function generateEmailCandidates(first: string, last: string, validDomains: string[], companySlug: string): string[] {
  const candidates: string[] = [];
  const hasDistinctLast = Boolean(last && last !== first);

  for (const domain of validDomains) {
    if (first) {
      if (hasDistinctLast) {
        candidates.push(
          `hr@${domain}`,
          `hiring@${domain}`,
          `careers@${domain}`,
          `hr${first}@${domain}`,
          `hr${first}${last}@${domain}`,
          `${first}.${last}@${domain}`,
          `${first}${last}@${domain}`,
          `${first}@${domain}`,
          `${first}_${last}@${domain}`,
          `${first[0]}.${last}@${domain}`,
          `${first[0]}${last}@${domain}`,
          `${last}@${domain}`,
        );
      } else {
        candidates.push(`${first}@${domain}`);
      }
    }
  }

  if (first && hasDistinctLast && companySlug) {
    candidates.push(`${first}${last}${companySlug}@gmail.com`);
  } else if (first && companySlug) {
    candidates.push(`${first}${companySlug}@gmail.com`);
  }

  return [...new Set(candidates)];
}

// ============================================================================
// STRICT VERIFIER (Rejects Catch-All Servers & Unverified Addresses)
// ============================================================================
async function findVerifiedEmail(
  first: string,
  last: string,
  companyName: string,
  savedDomain?: string | null,
): Promise<string | null> {
  const companySlug = companyName.toLowerCase().replace(/[^a-z0-9]/g, "");
  const mxDomains = await resolveCompanyDomains(companyName, savedDomain);

  const nonCatchAllDomains: string[] = [];
  for (const domain of mxDomains) {
    const canary = `nonexistent.canary.${Date.now()}@${domain}`;
    const isCatchAll = await verifyEmailSmtp(canary);
    if (isCatchAll) {
      console.log(`[Verifier] ${domain} is a catch-all server — skipping unprovable domain.`);
    } else {
      nonCatchAllDomains.push(domain);
    }
  }

  const candidates = generateEmailCandidates(first, last, nonCatchAllDomains, companySlug);
  if (candidates.length === 0) return null;

  console.log(`[Verifier] Testing ${candidates.length} permutations for ${first} ${last}...`);

  for (const candidate of candidates) {
    const isValid = await verifyEmailSmtp(candidate);
    if (isValid) {
      console.log(`[Verifier] Verified valid mailbox: ${candidate}`);
      return candidate;
    }
    await sleep(800);
  }

  return null;
}

// ============================================================================
// MAIN EXPORTED RECRUITER FINDER
// ============================================================================
export async function findRecruiters() {
  const { rows: targets } = await pool.query<JobRecord>(
    `SELECT * FROM jobs WHERE status = 'ranked' ORDER BY score DESC`,
  );
  if (targets.length === 0) return;

  console.log(`[Finder] Searching recruiters for ${targets.length} top-ranked jobs...`);
  const userDataDir = path.resolve("./browser-profile");
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    channel: "chrome",
    ignoreDefaultArgs: ["--enable-automation"],
    args: ["--disable-blink-features=AutomationControlled"],
  });

  const updateQuery = `
    UPDATE jobs
    SET recruiter_name = $1,
        recruiter_email = $2,
        recruiter_linkedin = $3,
        status = $4
    WHERE id = $5
  `;

  // Set of normalized company names already processed in this run
  const processedCompanies = new Set<string>();

  try {
    const page = context.pages()[0] || (await context.newPage());

    for (const job of targets) {
      const companyKey = normalizeCompany(job.company);

      // Skip if this company was already processed in this batch
      if (processedCompanies.has(companyKey)) {
        await pool.query(updateQuery, [null, null, null, "closed", job.id]);
        console.log(`[Finder] Skipping duplicate company in batch: ${job.company}`);
        continue;
      }

      processedCompanies.add(companyKey);

      try {
        const q = `site:linkedin.com/in ("Recruiter" OR "Talent Acquisition" OR "Engineering Manager" OR "Software Team Lead" OR "HR" OR "Human Resources" OR "IT Recruiter") "${job.company}"`;
        await page.goto(`https://www.google.com/search?q=${encodeURIComponent(q)}`, {
          waitUntil: "domcontentloaded",
        });
        await sleep(5000 + Math.random() * 6000);

        const firstResult = await page.evaluate(() => {
          const heading = document.querySelector("h3");
          const link = heading?.closest("a")?.href || "";
          return { title: heading?.textContent || "", link };
        });

        if (!firstResult.title || !firstResult.link.includes("linkedin.com/in/")) {
          console.log(`[Finder] No recruiter found for ${job.company}, skipping.`);
          await pool.query(updateQuery, [null, null, null, "closed", job.id]);
          continue;
        }

        const fullName = firstResult.title
          .split("-")[0]
          .trim()
          .replace(/[^a-zA-Z\s]/g, "")
          .trim();
        const parts = fullName.split(/\s+/);
        const first = (parts[0] || "").toLowerCase();
        const last = (parts[parts.length - 1] || "").toLowerCase();

        const verifiedEmail = await findVerifiedEmail(first, last, job.company, job.company_domain);

        await pool.query(updateQuery, [
          fullName,
          verifiedEmail,
          firstResult.link,
          verifiedEmail ? "contact_found" : "closed",
          job.id,
        ]);

        if (verifiedEmail) {
          console.log(`[Finder] Matched ${fullName} (${verifiedEmail}) for ${job.company}`);
        } else {
          console.log(`[Finder] No valid email verified for ${fullName} @ ${job.company}. Marked closed.`);
        }
      } catch (err) {
        console.error(`[Finder] Error on ${job.company}:`, (err as Error).message);
      }
    }
  } finally {
    await context.close().catch(() => {});
  }
}
