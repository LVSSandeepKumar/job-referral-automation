SELECT j.company, j.title, c.name, c.linkedin_url, c.dm_message
FROM job_contacts c
JOIN jobs j ON j.id = c.job_id
WHERE c.sent_manually = FALSE
ORDER BY j.score DESC, c.id ASC
LIMIT 20;

DELETE FROM jobs WHERE score < 90;

SELECT COUNT(*) FROM jobs 
WHERE status = 'sent';

UPDATE jobs SET status = 'ranked' WHERE status = 'closed';