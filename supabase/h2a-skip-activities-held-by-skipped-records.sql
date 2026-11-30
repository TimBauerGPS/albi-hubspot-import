-- One-time repair (2026-11-30): close the activities still shown as "waiting" whose contact or
-- organization was skipped. The sync already treats these activities as skipped (it never sends them),
-- but their activity_target / activity_delivery conflicts stayed open, so the Overview count only grew.
-- From this release on, skipping a record closes them at once; this clears the ones from before.
--
-- An activity still held by another open contact or organization is left alone.
-- Safe to run more than once.

begin;

with targets as (
  select c.id, c.company_id, s.id as skipped_conflict_id
  from public.h2a_conflicts c
  join lateral (
    select s.id from public.h2a_conflicts s
    where s.company_id = c.company_id and s.portal_id = c.portal_id
      and s.activity_object_type = c.object_type and s.activity_id = c.source_id
      and s.object_type in ('contacts', 'companies') and s.status = 'skipped'
    order by s.updated_at desc limit 1
  ) s on true
  where c.status = 'open' and c.conflict_type in ('activity_target', 'activity_delivery')
    and not exists (
      select 1 from public.h2a_conflicts o
      where o.company_id = c.company_id and o.portal_id = c.portal_id
        and o.activity_object_type = c.object_type and o.activity_id = c.source_id
        and o.object_type in ('contacts', 'companies') and o.status in ('open', 'resolving'))
), closed as (
  update public.h2a_conflicts c
  set status = 'skipped', resolution_action = 'skip', resolved_at = pg_catalog.now(), updated_at = pg_catalog.now()
  from targets t
  where c.company_id = t.company_id and c.id = t.id
  returning c.id, c.company_id, t.skipped_conflict_id
)
insert into public.h2a_conflict_events (company_id, conflict_id, event_type, resolution_action, sanitized_details, created_at)
select company_id, id, 'skipped', 'skip',
  pg_catalog.jsonb_build_object('skippedBy', 'held_for_skipped_record', 'conflictId', skipped_conflict_id, 'repair', '2026-11-30'),
  pg_catalog.now()
from closed;

commit;

-- Check: what is still waiting (expect only activities whose record is open, or none).
select c.reason, count(*) as still_waiting
from public.h2a_conflicts c
where c.status = 'open' and c.conflict_type = 'activity_target'
group by c.reason order by count(*) desc;
