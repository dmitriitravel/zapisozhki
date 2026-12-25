-- Only the password salt and an authenticated, encrypted key check are public to the owner.
create table public.memo_vaults (
  user_id uuid primary key references auth.users(id) on delete cascade,
  salt text not null check (salt ~ '^[A-Za-z0-9_-]{22}$'),
  key_check text not null check (key_check like 'memo1.%'),
  created_at timestamptz not null default now()
);
alter table public.memo_vaults enable row level security;
revoke all on public.memo_vaults from public, anon, authenticated;
grant select, insert on public.memo_vaults to authenticated;
create policy vault_read on public.memo_vaults for select to authenticated
  using (user_id = (select auth.uid()));
create policy vault_create on public.memo_vaults for insert to authenticated
  with check (user_id = (select auth.uid()));

-- Only backend authentication may update Telegram identity.
revoke update on public.profiles from public, anon, authenticated;
grant update (settings, settings_updated_at, updated_at) on public.profiles to authenticated;

insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values ('memo-encrypted','memo-encrypted',false,10485760,array['application/octet-stream']);
create policy encrypted_images_owner on storage.objects for all to authenticated
  using (bucket_id = 'memo-encrypted' and (storage.foldername(name))[1] = (select auth.uid())::text)
  with check (bucket_id = 'memo-encrypted' and (storage.foldername(name))[1] = (select auth.uid())::text);
-- Refuse stale cleanup requests for images still used by the active collection.
create policy protect_active_images on storage.objects as restrictive for delete to authenticated
  using (bucket_id <> 'memo-encrypted' or not exists (
    select from public.cards c join public.memo_vaults v on v.user_id=c.user_id
    where c.user_id=(select auth.uid()) and c.deleted_at is null
      and storage.objects.name=c.user_id::text || '/' || v.salt || '/' || c.image_id));
-- Keep legacy downloads and cleanup available but block plain uploads after activation.
create policy legacy_image_insert_guard on storage.objects as restrictive for insert to authenticated
  with check (bucket_id <> 'card-images' or not exists (select 1 from public.memo_vaults where user_id=(select auth.uid())));
create policy legacy_image_update_guard on storage.objects as restrictive for update to authenticated
  with check (bucket_id <> 'card-images' or not exists (select 1 from public.memo_vaults where user_id=(select auth.uid())));

-- Move the original worker outside the exposed API. Its caller's RLS still applies.
create schema memo_internal;
revoke all on schema memo_internal from public;
grant usage on schema memo_internal to authenticated;
alter function public.sync_push(jsonb) set schema memo_internal;

create function public.sync_push(payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
  owner_id uuid := auth.uid();
  active_salt text;
  result jsonb;
begin
  if owner_id is null then raise exception 'Authentication required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(owner_id::text, 0));
  select salt into active_salt from public.memo_vaults where user_id=owner_id;
  if (payload->>'vaultSalt') is distinct from active_salt then
    raise exception 'Vault state changed. Reopen MemoCards';
  end if;
  if active_salt is not null and (
    exists (select from jsonb_array_elements(payload->'decks') e
      where coalesce(e->>'title','') not like 'memo1.%' or coalesce(e->>'description','') <> ''
      or coalesce(e->>'emoji','') <> '' or e->>'libraryId' is not null)
    or exists (select from jsonb_array_elements(payload->'cards') e
      where coalesce(e->>'question','') not like 'memo1.%' or coalesce(e->>'answer','') <> ''
      or e->>'thumbnailDataUrl' is not null)
  ) then raise exception 'Expected encrypted content'; end if;
  if active_salt is not null and exists (
    select from jsonb_array_elements(payload->'cards') e
    where e->>'imageId' is not null and not exists (
      select from storage.objects o where o.bucket_id='memo-encrypted'
        and o.name=owner_id::text || '/' || active_salt || '/' || (e->>'imageId'))
  ) then raise exception 'Image not saved'; end if;
  result := memo_internal.sync_push(payload);
  if exists (select from jsonb_array_elements(payload->'cards') e where not exists
    (select from public.cards c where c.user_id=owner_id and c.id=e->>'id' and c.updated_at >= (e->>'updatedAt')::bigint))
  then raise exception 'Card not saved'; end if;
  return result;
end;
$$;
revoke all on function public.sync_push(jsonb) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;

-- Switch one user atomically. Never truncate, revive tombstones or overwrite a concurrent change.
create function public.enable_memo_vault(payload jsonb)
returns void language plpgsql security invoker set search_path='' as $$
declare
  owner_id uuid := auth.uid();
  affected bigint;
begin
  if owner_id is null then raise exception 'Authentication required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(owner_id::text, 0));
  insert into public.memo_vaults(user_id,salt,key_check)
    values(owner_id,payload->>'salt',payload->>'check');
  update public.decks d set title=e->>'title',description='',emoji='',library_id=null
    from jsonb_array_elements(payload->'decks') e
    where d.user_id=owner_id and d.id=e->>'id' and d.updated_at=(e->>'updatedAt')::bigint
      and (e->>'title') like 'memo1.%';
  get diagnostics affected = row_count;
  if affected <> (select count(*) from public.decks where user_id=owner_id)
     or affected is distinct from jsonb_array_length(payload->'decks')
    then raise exception 'Decks changed during encryption'; end if;
  update public.cards c set question=e->>'question',answer='',thumbnail_data_url=null
    from jsonb_array_elements(payload->'cards') e
    where c.user_id=owner_id and c.id=e->>'id' and c.updated_at=(e->>'updatedAt')::bigint
      and c.image_id is not distinct from (e->>'imageId') and c.deck_id=e->>'deckId'
      and (e->>'question') like 'memo1.%'
      and (c.image_id is null or c.deleted_at is not null or exists (
        select from storage.objects o where o.bucket_id='memo-encrypted'
          and o.name=owner_id::text || '/' || (payload->>'salt') || '/' || c.image_id));
  get diagnostics affected = row_count;
  if affected <> (select count(*) from public.cards where user_id=owner_id)
     or affected is distinct from jsonb_array_length(payload->'cards')
    then raise exception 'Cards or images changed during encryption'; end if;
end;
$$;
revoke all on function public.enable_memo_vault(jsonb) from public, anon;
grant execute on function public.enable_memo_vault(jsonb) to authenticated;
