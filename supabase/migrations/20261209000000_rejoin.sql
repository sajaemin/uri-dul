-- Getting back in with only the invite code.
-- When one person's phone loses its sign-in (app removed, Safari data cleared), the couple still lists the old
-- sign-in, so the invite code says "full". Now that person can say who they are and ask to come back; the
-- other person, who is still in, sees the request in the app and lets them in (or says no).
-- Nobody gets in with the code alone: the person already inside has to approve.

alter table public.couples add column if not exists rejoin_uid uuid;
alter table public.couples add column if not exists rejoin_slot text;
alter table public.couples add column if not exists rejoin_at timestamptz;

-- my_info also tells the person inside about a waiting request for the other place
create or replace function public.my_info() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.couples; r text;
begin
  select * into c from public.couples where me = auth.uid() or partner = auth.uid() limit 1;
  if not found then return null; end if;
  r := case when c.me = auth.uid() then 'me' else 'partner' end;
  return jsonb_build_object(
    'couple_id', c.id,
    'code', c.code,
    'role', r,
    'rc', case when r = 'me' then c.me_rc else c.partner_rc end,
    'me_joined', c.me is not null,
    'partner_joined', c.partner is not null,
    'joined_at', case when c.partner_joined_at is null then null else floor(extract(epoch from c.partner_joined_at) * 1000)::bigint end,
    'rejoin', case when c.rejoin_uid is not null and c.rejoin_slot <> r and c.rejoin_at > now() - interval '1 day'
      then jsonb_build_object('slot', c.rejoin_slot, 'at', floor(extract(epoch from c.rejoin_at) * 1000)::bigint) end);
end $$;

-- A phone that started a new empty couple by mistake can still use an invite code: the empty one is left behind.
create or replace function public.join_couple(p_code text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare c public.couples; mine public.couples;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  select * into mine from public.couples where me = auth.uid() or partner = auth.uid() limit 1;
  if found then
    if mine.code = upper(trim(p_code)) or mine.partner is not null then return public.my_info(); end if;
  end if;
  select * into c from public.couples where code = upper(trim(p_code)) for update;
  if not found then raise exception 'code_not_found'; end if;
  if c.partner is not null then raise exception 'couple_full'; end if;
  delete from public.couples where me = auth.uid() and partner is null and id <> c.id;
  update public.couples set partner = auth.uid(), partner_rc = public.gen_code(8), partner_joined_at = coalesce(partner_joined_at, now()) where id = c.id;
  return public.my_info();
end $$;

-- the two names, so the person coming back can pick theirs (only after the code was found to be full)
create or replace function public.rejoin_names(p_code text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.couples; d jsonb;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  select * into c from public.couples where code = upper(trim(p_code));
  if not found then raise exception 'code_not_found'; end if;
  select data into d from public.docs where couple_id = c.id and coll = 'couple' and id = 'main';
  return jsonb_build_object('me', nullif(left(coalesce(d->'me'->>'name', ''), 20), ''), 'partner', nullif(left(coalesce(d->'partner'->>'name', ''), 20), ''));
end $$;

create or replace function public.request_rejoin(p_code text, p_slot text) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare c public.couples;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  if p_slot is null or p_slot not in ('me', 'partner') then raise exception 'bad_slot'; end if;
  select * into c from public.couples where code = upper(trim(p_code)) for update;
  if not found then raise exception 'code_not_found'; end if;
  if c.me = auth.uid() or c.partner = auth.uid() then return jsonb_build_object('pending', false, 'info', public.my_info()); end if;
  -- someone else asked a moment ago: let that one be answered first
  if c.rejoin_uid is not null and c.rejoin_uid <> auth.uid() and c.rejoin_at > now() - interval '10 minutes' then raise exception 'rejoin_busy'; end if;
  -- asking again within two minutes does not ping the other phone again
  if c.rejoin_uid = auth.uid() and c.rejoin_slot = p_slot and c.rejoin_at > now() - interval '2 minutes' then return jsonb_build_object('pending', true); end if;
  update public.couples set rejoin_uid = auth.uid(), rejoin_slot = p_slot, rejoin_at = now() where id = c.id;
  insert into public.docs (couple_id, coll, id, data, by_user)
    values (c.id, 'rejoin', 'req', jsonb_build_object('slot', p_slot, 'at', floor(extract(epoch from now()) * 1000)::bigint), auth.uid())
    on conflict (couple_id, coll, id) do update set data = excluded.data, by_user = excluded.by_user;
  return jsonb_build_object('pending', true);
end $$;

-- the waiting phone asks how it went: let in (my_info), still waiting, or not (refused or too old)
create or replace function public.rejoin_status(p_code text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare c public.couples;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  select * into c from public.couples where code = upper(trim(p_code));
  if not found then raise exception 'code_not_found'; end if;
  if c.me = auth.uid() or c.partner = auth.uid() then return jsonb_build_object('pending', false, 'info', public.my_info()); end if;
  return jsonb_build_object('pending', coalesce(c.rejoin_uid = auth.uid() and c.rejoin_at > now() - interval '1 day', false));
end $$;

create or replace function public.cancel_rejoin(p_code text) returns void
language plpgsql volatile security definer set search_path = public as $$
declare c public.couples;
begin
  select * into c from public.couples where code = upper(trim(p_code)) for update;
  if found and c.rejoin_uid = auth.uid() then
    update public.couples set rejoin_uid = null, rejoin_slot = null, rejoin_at = null where id = c.id;
    delete from public.docs where couple_id = c.id and coll = 'rejoin';
  end if;
end $$;

-- the person inside answers. Yes: the new sign-in takes the other place and sees everything as before
-- (same records, same recovery code, same widget key); the old sign-in loses access and its alerts stop.
create or replace function public.answer_rejoin(p_ok boolean) returns jsonb
language plpgsql volatile security definer set search_path = public as $$
declare c public.couples; r text; v_new uuid; v_old uuid;
begin
  if auth.uid() is null then raise exception 'not_signed_in'; end if;
  select * into c from public.couples where me = auth.uid() or partner = auth.uid() limit 1 for update;
  if not found then raise exception 'no_couple'; end if;
  r := case when c.me = auth.uid() then 'me' else 'partner' end;
  if c.rejoin_uid is null or c.rejoin_slot = r or c.rejoin_at <= now() - interval '1 day' then raise exception 'no_request'; end if;
  v_new := c.rejoin_uid;
  update public.couples set rejoin_uid = null, rejoin_slot = null, rejoin_at = null where id = c.id;
  delete from public.docs where couple_id = c.id and coll = 'rejoin';
  if p_ok then
    v_old := case when c.rejoin_slot = 'me' then c.me else c.partner end;
    -- the returning phone leaves anything it started meanwhile
    delete from public.couples where me = v_new and partner is null and id <> c.id;
    update public.couples set partner = null where partner = v_new and id <> c.id;
    update public.couples set me = null where me = v_new and id <> c.id;
    if v_old is not null then delete from public.push_subs where user_id = v_old and couple_id = c.id; end if;
    if c.rejoin_slot = 'me' then
      update public.couples set me = v_new where id = c.id;
    else
      update public.couples set partner = v_new, partner_joined_at = coalesce(partner_joined_at, now()) where id = c.id;
    end if;
  end if;
  return public.my_info();
end $$;

revoke all on function public.rejoin_names(text), public.request_rejoin(text, text), public.rejoin_status(text), public.cancel_rejoin(text), public.answer_rejoin(boolean) from public, anon;
grant execute on function public.rejoin_names(text), public.request_rejoin(text, text), public.rejoin_status(text), public.cancel_rejoin(text), public.answer_rejoin(boolean) to authenticated;

-- tell the person inside right away (the notify function sends it to the place that was not claimed)
drop trigger if exists docs_notify_rejoin on public.docs;
create trigger docs_notify_rejoin after insert or update on public.docs
  for each row when (new.coll = 'rejoin')
  execute function private.on_doc_change();
