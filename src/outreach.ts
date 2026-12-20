import "dotenv/config";
import { GoogleGenAI } from "@google/genai";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import type { JobRecord } from "./db.js";
import { pool } from "./db.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || "" });

const transporter = nodemailer.createTransport({
  service: "gmail",
  auth: {
    user: process.env.GMAIL_USER,
    pass: process.env.GMAIL_APP_PASSWORD,
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function normalizeCompany(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

// Helper: Checks [Gmail]/Sent Mail for any email sent to this recipient in the last 3 days
async function sentInLast3Days(client: ImapFlow, recipientEmail: string): Promise<boolean> {
  const threeDaysAgo = new Date();
  threeDaysAgo.setDate(threeDaysAgo.getDate() - 3);

  const lock = await client.getMailboxLock("[Gmail]/Sent Mail");
  try {
    const messages = await client.search({
      to: recipientEmail,
      since: threeDaysAgo,
    });
    return Boolean(messages && messages.length > 0);
  } finally {
    lock.release();
  }
}

export async function checkInboxReplies() {
  console.log("[IMAP] Checking inbox for recruiter replies and bounces...");
  const { rows: activeThreads } = await pool.query<JobRecord>(
    `SELECT * FROM jobs WHERE status = 'sent' AND recruiter_email IS NOT NULL`,
  );
  if (activeThreads.length === 0) return;

  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: {
      user: process.env.GMAIL_USER!,
      pass: process.env.GMAIL_APP_PASSWORD!,
    },
    logger: false,
  });

  await client.connect();
  const lock = await client.getMailboxLock("INBOX");

  try {
    for (const job of activeThreads) {
      // 1. Check if recruiter replied
      const replies = await client.search({ from: job.recruiter_email! });
      if (replies && replies.length > 0) {
        await pool.query(`UPDATE jobs SET status = 'replied' WHERE id = $1`, [job.id]);
        console.log(`[IMAP] REPLY DETECTED from ${job.recruiter_name} (${job.company})! Stopped follow-ups.`);
        continue;
      }

      // 2. Check if Gmail bounced the email ("Address not found")
      const bounces = await client.search({
        from: "mailer-daemon@googlemail.com",
        body: job.recruiter_email!,
      });
      if (bounces && bounces.length > 0) {
        await pool.query(`UPDATE jobs SET status = 'closed' WHERE id = $1`, [job.id]);
        console.log(`[IMAP] BOUNCE DETECTED for ${job.recruiter_email} (${job.company}). Marked closed.`);
      }
    }
  } finally {
    lock.release();
    await client.logout();
  }
}

export async function draftPersonalizedEmail(
  job: JobRecord,
  maxRetries = 4,
): Promise<{ subject: string; body: string }> {
  const firstName = (job.recruiter_name || "there").split(" ")[0];
  const prompt = `
Write a short, polite, high-converting cold referral request email explaining how I could be a great fit aligning my skills and mindset with job description (maximum 250 words).
Return ONLY JSON: {"subject": "...", "body": "..."}.
Details:
- Recipient First Name: ${firstName}
- Company: ${job.company}
- Role Title: ${job.title}
- Job Link: ${job.url}
- Key Fit Reasons: ${job.match_reasons}
- Sender Name: ${process.env.YOUR_NAME}
- Sender Profile: ${process.env.YOUR_PORTFOLIO_OR_LINKEDIN}
Do not use buzzwords. Ask directly if they could refer or point to the hiring manager.
`;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const res = await ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        contents: prompt,
        config: { responseMimeType: "application/json" },
      });

      const rawText = res.text?.trim() || "";
      if (!rawText) {
        throw new Error("Empty response from Gemini");
      }

      const parsed = JSON.parse(rawText) as { subject?: string; body?: string };
      if (!parsed.subject?.trim() || !parsed.body?.trim()) {
        throw new Error("Missing subject or body in Gemini JSON response");
      }

      return {
        subject: parsed.subject.trim(),
        body: parsed.body.trim(),
      };
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const isNonRetryable =
        msg.includes("API_KEY_INVALID") ||
        msg.includes("PERMISSION_DENIED") ||
        msg.includes("NOT_FOUND");

      if (isNonRetryable || attempt === maxRetries) {
        console.warn(
          `[AI] Draft failed for ${job.company} after ${attempt} attempt(s): ${msg}. Using fallback template.`,
        );
        break;
      }

      const backoffMs = 5000 * Math.pow(2, attempt - 1); // 5s, 10s, 20s, 40s
      console.warn(
        `[AI] Attempt ${attempt}/${maxRetries} failed for ${job.company} (${msg}). Retrying in ${backoffMs / 1000}s...`,
      );
      await sleep(backoffMs);
    }
  }

  // Fallback template so outreach never drops an email if Gemini is temporarily down
  return {
    subject: `Referral request for ${job.title} at ${job.company}`,
    body: `Hi ${firstName},\n\nI came across the ${job.title} opening at ${job.company} (${job.url}) and would love to be considered for a referral.\n\nWith 2 years of full-stack JavaScript/MERN experience, my background aligns closely with this role (${job.match_reasons || "building scalable full-stack web applications"}). You can view my work here: ${process.env.YOUR_PORTFOLIO_OR_LINKEDIN}.\n\nIf you're open to referring me or pointing me toward the right hiring manager, I'd really appreciate it.\n\nBest regards,\n${process.env.YOUR_NAME}`,
  };
}

export async function processOutreachQueue() {
  await checkInboxReplies();

  const maxDaily = Number(process.env.MAX_DAILY_EMAILS || 18);
  const maxFollowups = Number(process.env.MAX_FOLLOWUPS || 3);
  const intervalDays = Number(process.env.FOLLOWUP_INTERVAL_DAYS || 3);

  const { rows: countRows } = await pool.query<{ count: string }>(
    `SELECT COUNT(*)::text AS count FROM jobs WHERE last_contacted_at::date = CURRENT_DATE`,
  );

  let remainingQuota = Math.max(0, maxDaily - Number(countRows[0]?.count || 0));
  if (remainingQuota === 0) {
    console.log("[Outreach] Daily email cap reached. Waiting until tomorrow.");
    return;
  }

  // Build a Set of normalized company names already contacted today
  const { rows: recentCompanies } = await pool.query<{ company: string }>(
    `SELECT DISTINCT company FROM jobs WHERE last_contacted_at::date = CURRENT_DATE AND company IS NOT NULL`,
  );
  const contactedCompanies = new Set<string>(
    recentCompanies.map((r) => normalizeCompany(r.company)),
  );

  const sentClient = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: {
      user: process.env.GMAIL_USER!,
      pass: process.env.GMAIL_APP_PASSWORD!,
    },
    logger: false,
  });

  await sentClient.connect();

  try {
    // 1. Send Initial Referral Requests
    const { rows: newLeads } = await pool.query<JobRecord>(
      `SELECT * FROM jobs WHERE status = 'contact_found' ORDER BY score DESC LIMIT $1`,
      [remainingQuota],
    );

    for (const job of newLeads) {
      if (!job.recruiter_email) continue;

      const companyKey = normalizeCompany(job.company);
      if (contactedCompanies.has(companyKey)) {
        console.log(`[Outreach] Skipped initial email to ${job.recruiter_email} (${job.company} already contacted today).`);
        continue;
      }

      if (await sentInLast3Days(sentClient, job.recruiter_email)) {
        console.log(`[Outreach] Skipped initial email to ${job.recruiter_email} (already messaged in last 3 days).`);
        contactedCompanies.add(companyKey);
        continue;
      }

      try {
        const draft = await draftPersonalizedEmail(job);
        const info = await transporter.sendMail({
          from: `"${process.env.YOUR_NAME}" <${process.env.GMAIL_USER}>`,
          to: job.recruiter_email,
          subject: draft.subject,
          text: draft.body,
        });

        await pool.query(
          `UPDATE jobs
           SET status = 'sent',
               email_subject = $1,
               message_id = $2,
               followup_count = 0,
               last_contacted_at = NOW()
           WHERE id = $3`,
          [draft.subject, info.messageId, job.id],
        );

        contactedCompanies.add(companyKey);
        remainingQuota--;
        console.log(`[Outreach] Sent initial email to ${job.recruiter_email} (${job.company})`);
        await sleep(15000);
      } catch (err) {
        console.error(`[Outreach] Send failed for ${job.recruiter_email}:`, (err as Error).message);
      }
    }

    if (remainingQuota === 0) return;

    // 2. Send Threaded Follow-Ups for Unreplied Threads
    const { rows: dueFollowups } = await pool.query<JobRecord>(
      `SELECT * FROM jobs
       WHERE status = 'sent'
         AND followup_count < $1
         AND last_contacted_at <= NOW() - ($2 || ' days')::interval
       LIMIT $3`,
      [maxFollowups, intervalDays, remainingQuota],
    );

    for (const job of dueFollowups) {
      if (!job.recruiter_email) continue;

      const companyKey = normalizeCompany(job.company);
      if (contactedCompanies.has(companyKey)) {
        console.log(`[Outreach] Skipped follow-up to ${job.recruiter_email} (${job.company} already contacted today).`);
        continue;
      }

      if (await sentInLast3Days(sentClient, job.recruiter_email)) {
        console.log(`[Outreach] Skipped follow-up to ${job.recruiter_email} (already messaged in last 3 days).`);
        contactedCompanies.add(companyKey);
        continue;
      }

      const firstName = (job.recruiter_name || "there").split(" ")[0];
      const bumpNumber = job.followup_count + 1;
      const followupText = `Hi ${firstName},\n\nJust floating this back to the top of your inbox in case it got buried. Would love to be considered for a referral for the ${job.title} opening at ${job.company} (${job.url}).\n\nThanks so much,\n${process.env.YOUR_NAME}`;

      try {
        const info = await transporter.sendMail({
          from: `"${process.env.YOUR_NAME}" <${process.env.GMAIL_USER}>`,
          to: job.recruiter_email,
          subject: `Re: ${job.email_subject}`,
          inReplyTo: job.message_id || undefined,
          references: job.message_id || undefined,
          text: followupText,
        });

        const nextStatus = bumpNumber >= maxFollowups ? "closed" : "sent";
        await pool.query(
          `UPDATE jobs
           SET followup_count = $1,
               message_id = $2,
               status = $3,
               last_contacted_at = NOW()
           WHERE id = $4`,
          [bumpNumber, info.messageId, nextStatus, job.id],
        );

        contactedCompanies.add(companyKey);
        console.log(`[Outreach] Sent follow-up #${bumpNumber} to ${job.recruiter_email}`);
        await sleep(15000);
      } catch (err) {
        console.error(`[Outreach] Follow-up failed for ${job.recruiter_email}:`, (err as Error).message);
      }
    }
  } finally {
    await sentClient.logout();
  }
}