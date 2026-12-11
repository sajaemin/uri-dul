-- Lighter syncing. Phones used to download every record of the couple each time the app came back to the
-- front. Now they keep a copy and ask only for what changed since their last look: records whose updated_at
-- moved on, and records that were deleted (kept here for 40 days; a phone away longer simply reloads all).

create table if not exists public.doc_deletes (
  couple_id uuid not null,
  coll text not null,
  id text not null,
  deleted_at timestamptz not null default now()
);
create index if not exists doc_deletes_couple_at on public.doc_deletes (couple_id, deleted_at);
alter table public.doc_deletes enable row level security;
drop policy if exists doc_deletes_select on public.doc_deletes;
create policy doc_deletes_select on public.doc_deletes for select to authenticated using (couple_id = public.my_couple());
grant select on public.doc_deletes to authenticated;

create or replace function private.on_doc_delete() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into public.doc_deletes (couple_id, coll, id) values (old.couple_id, old.coll, old.id);
  return old;
end $$;
drop trigger if exists docs_deleted on public.docs;
create trigger docs_deleted after delete on public.docs for each row execute function private.on_doc_delete();

-- the list only needs to cover phones that were away for a while
select cron.unschedule('uridul-doc-deletes') where exists (select 1 from cron.job where jobname = 'uridul-doc-deletes');
select cron.schedule('uridul-doc-deletes', '30 18 * * *', $cron$delete from public.doc_deletes where deleted_at < now() - interval '40 days'$cron$);
