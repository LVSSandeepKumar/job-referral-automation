import "dotenv/config";
import fs from "fs";
import { GoogleGenAI } from "@google/genai";
import { pool } from "./db.js";
import type { JobRecord } from "./db.js";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY || "" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface RankResult {
  score: number;
  reasons: string[];
}

async function scoreJobWithRetry(prompt: string, jobLabel: string, maxRetries = 4): Promise<RankResult> {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: "gemini-3.5-flash-lite",
        contents: prompt,
        config: { responseMimeType: "application/json" },
      });

      const rawText = response.text?.trim() || "";
      if (!rawText) {
        throw new Error("Empty response from Gemini");
      }

      const parsed = JSON.parse(rawText) as { score?: unknown; reasons?: unknown };
      const score = Number(parsed.score);
      if (Number.isNaN(score) || !Array.isArray(parsed.reasons)) {
        throw new Error("Invalid JSON schema returned by Gemini");
      }

      return {
        score: Math.max(0, Math.min(100, score)),
        reasons: parsed.reasons.map((r) => String(r)),
      };
    } catch (err) {
      const msg = (err as Error).message || String(err);
      const isNonRetryable =
        msg.includes("API_KEY_INVALID") || msg.includes("PERMISSION_DENIED") || msg.includes("NOT_FOUND");

      if (isNonRetryable || attempt === maxRetries) {
        throw new Error(`Exhausted ${attempt} attempt(s): ${msg}`);
      }

      const backoffMs = 5000 * Math.pow(2, attempt - 1); // 5s, 10s, 20s, 40s
      console.warn(
        `[Ranker] Attempt ${attempt}/${maxRetries} failed for ${jobLabel} (${msg}). Retrying in ${backoffMs / 1000}s...`,
      );
      await sleep(backoffMs);
    }
  }

  throw new Error("Unexpected exit from retry loop");
}

export async function rankNewJobs() {
  const resume = fs.readFileSync("resume.txt", "utf-8");
  const minScore = Number(process.env.MIN_RANK_SCORE || 75);

  const { rows: unranked } = await pool.query<JobRecord>(`SELECT * FROM jobs WHERE status = 'scraped'`);
  console.log(`[Ranker] Evaluating ${unranked.length} unranked jobs...`);

  for (const job of unranked) {
    const jobLabel = `${job.title} @ ${job.company} (ID ${job.id})`;
    const prompt = `
You are an expert technical recruiter. Score how well this job matches the candidate's resume and preferences on a scale of 0 to 100.
Return ONLY valid JSON with keys: "score" (number), "reasons" (array of 3 concise strings).

CANDIDATE RESUME & PREFERENCES:
${resume}

JOB TITLE: ${job.title}
COMPANY: ${job.company}
JOB DESCRIPTION:
${(job.description || "").slice(0, 20000)}
`;

    try {
      const { score, reasons } = await scoreJobWithRetry(prompt, jobLabel);
      const status = score >= minScore ? "ranked" : "rejected";

      await pool.query(`UPDATE jobs SET score = $1, match_reasons = $2, status = $3 WHERE id = $4`, [
        score,
        JSON.stringify(reasons),
        status,
        job.id,
      ]);

      console.log(`[Ranker] [${score}/100] ${job.title} @ ${job.company} -> ${status}`);

      // Fresh randomized delay per request to stay safely within free-tier RPM limits
      const humanDelay = 6000 + Math.random() * 3000;
      await sleep(humanDelay);
    } catch (err) {
      // Keeps status = 'scraped' so the job is retried on the next run
      console.error(`[Ranker] Failed on ${jobLabel}:`, (err as Error).message);
    }
  }
}
