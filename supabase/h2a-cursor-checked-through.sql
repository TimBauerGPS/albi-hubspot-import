-- When a live run last read each activity type to the end with nothing held back (2026-11-30).
-- The Overview's "Activities synced through" uses the later of this and the type's last delivered activity, so a
-- type with nothing new (no meetings this week) no longer makes the whole sync look days behind.
-- Run once; safe to run again. Until it runs, the sync and Overview work as before.

alter table public.h2a_cursors add column if not exists checked_through timestamptz;
