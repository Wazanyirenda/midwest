-- Failed print jobs can be archived from the Printing page, so a job that
-- will never print (a test, a printer that was replaced) stops counting as
-- "needs a look". Archiving only hides it; it can be restored, or deleted
-- outright by an admin. Queued and printed jobs are never archived.

alter table print_jobs add column if not exists archived_at timestamptz;

create index if not exists print_jobs_archived_at_idx
  on print_jobs (archived_at) where archived_at is not null;
