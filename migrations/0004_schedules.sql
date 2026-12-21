-- Schedules (spec §8.3): a 5-field cron expression evaluated in an IANA time zone, an on/off
-- switch, and the last occurrence the scheduler claimed ("YYYY-MM-DDTHH:mm" in that zone).
-- runs.triggered_by gains the value 'schedule' (the column has no CHECK).
ALTER TABLE jobs ADD COLUMN schedule_cron TEXT;
ALTER TABLE jobs ADD COLUMN schedule_tz TEXT;
ALTER TABLE jobs ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
ALTER TABLE jobs ADD COLUMN last_scheduled_key TEXT;
