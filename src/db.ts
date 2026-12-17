import { Pool } from 'pg';

export const pool = new Pool({
  connectionString: process.env.DATABASE_URL
});

export async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS jobs (
      id SERIAL PRIMARY KEY,
      job_hash VARCHAR(64) UNIQUE NOT NULL,
      title TEXT NOT NULL,
      company TEXT NOT NULL,
      company_domain TEXT,
      location TEXT,
      url TEXT NOT NULL,
      description TEXT,
      posted_at TIMESTAMPTZ DEFAULT NOW(),
      score INTEGER DEFAULT -1,
      match_reasons TEXT,
      recruiter_name TEXT,
      recruiter_email TEXT,
      recruiter_linkedin TEXT,
      status VARCHAR(32) DEFAULT 'scraped',
      -- Status flow: scraped -> ranked -> rejected | contact_found -> sent -> replied | closed
      email_subject TEXT,
      message_id TEXT,
      followup_count INTEGER DEFAULT 0,
      last_contacted_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
  `);
}

export interface JobRecord {
  id: number;
  job_hash: string;
  title: string;
  company: string;
  company_domain: string | null;
  location: string | null;
  url: string;
  description: string | null;
  posted_at: string | null;
  score: number;
  match_reasons: string | null;
  recruiter_name: string | null;
  recruiter_email: string | null;
  recruiter_linkedin: string | null;
  status: string;
  email_subject: string | null;
  message_id: string | null;
  followup_count: number;
  last_contacted_at: string | null;
}