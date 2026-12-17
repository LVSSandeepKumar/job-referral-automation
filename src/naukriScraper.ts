import type { Page } from 'playwright';
import crypto from 'crypto';
import { pool } from './db.js';

function hashJob(company: string, title: string, url: string): string {
  return crypto.createHash('sha256').update(`${company}|${title}|${url}`).digest('hex').slice(0, 24);
}

const INSERT_QUERY = `
  INSERT INTO jobs (job_hash, title, company, company_domain, location, url, description, posted_at, status)
  VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), 'scraped')
  ON CONFLICT (job_hash) DO NOTHING
`;

export async function scrapeNaukriViaApi(page: Page, rawQuery: string, rawLocation: string) {
  const cleanQuery = rawQuery.replace(/"/g, '').trim().toLowerCase().replace(/\s+/g, '-');
  const cleanLoc = rawLocation.replace(/"/g, '').trim().toLowerCase().replace(/\s+/g, '-');
  const searchUrl = `https://www.naukri.com/${cleanQuery}-jobs-in-${cleanLoc}?jobAge=7`;

  // 1. Start waiting for the internal search API BEFORE triggering navigation
  const apiResponsePromise = page.waitForResponse(
    (res) => res.url().includes('/jobapi/v3/search') && res.status() === 200,
    { timeout: 25000 }
  );

  // 2. Navigate to the normal search page (automatically attaches your session & headers)
  await page.goto(searchUrl, { waitUntil: 'domcontentloaded' });

  // 3. Await and parse the intercepted JSON payload
  const apiResponse = await apiResponsePromise;
  const payload = await apiResponse.json();
  const jobDetails = payload?.jobDetails || [];

  console.log(`[Naukri API] Intercepted ${jobDetails.length} jobs`);

  for (const job of jobDetails) {
    const title = job.title || 'Unknown Role';
    const company = job.companyName || 'Unknown';
    const jdUrl = job.jdURL ? `https://www.naukri.com${job.jdURL}` : searchUrl;
    const domain = `${company.toLowerCase().replace(/[^a-z0-9]/g, '')}.com`;

    // Extract location from placeholders array
    const locObj = (job.placeholders || []).find((p: any) => p.type === 'location');
    const jobLocation = locObj?.label || rawLocation;

    // Combine skills, experience, and snippet into a clean description for your ranker
    const expObj = (job.placeholders || []).find((p: any) => p.type === 'experience');
    const description = [
      `Experience: ${expObj?.label || 'Not specified'}`,
      `Skills: ${job.tagsAndSkills || 'N/A'}`,
      `Summary: ${(job.jobDescription || '').replace(/<[^>]+>/g, ' ').trim()}`,
    ].join('\n');

    const job_hash = hashJob(company, title, jdUrl);

    await pool.query(INSERT_QUERY, [
      job_hash,
      title,
      company,
      domain,
      jobLocation,
      jdUrl,
      description.slice(0, 6000),
    ]);
    console.log(`[Naukri API] Saved: ${title} @ ${company}`);
  }
}