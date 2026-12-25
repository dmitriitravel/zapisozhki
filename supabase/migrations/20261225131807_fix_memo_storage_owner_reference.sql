-- storage.objects.owner_id shadows the unqualified PL/pgSQL variable when
-- a vault checks its uploaded images. Keep the caller's rights and RLS.
create or replace function public.sync_push(payload jsonb)
returns jsonb language plpgsql security invoker set search_path='' as $$
<<vault_context>>
declare
  v_memo_user_id uuid := auth.uid();
  active_salt text;
  result jsonb;
begin
  if v_memo_user_id is null then raise exception 'Authentication required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_memo_user_id::text, 0));
  select salt into active_salt from public.memo_vaults where user_id=v_memo_user_id;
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
        and o.name=vault_context.v_memo_user_id::text || '/' || active_salt || '/' || (e->>'imageId'))
  ) then raise exception 'Image not saved'; end if;
  result := memo_internal.sync_push(payload);
  if exists (select from jsonb_array_elements(payload->'cards') e where not exists
    (select from public.cards c where c.user_id=v_memo_user_id and c.id=e->>'id' and c.updated_at >= (e->>'updatedAt')::bigint))
  then raise exception 'Card not saved'; end if;
  return result;
end;
$$;
revoke all on function public.sync_push(jsonb) from public, anon;
grant execute on function public.sync_push(jsonb) to authenticated;

-- Switch one user atomically. Never truncate, revive tombstones or overwrite a concurrent change.
create or replace function public.enable_memo_vault(payload jsonb)
returns void language plpgsql security invoker set search_path='' as $$
<<vault_context>>
declare
  v_memo_user_id uuid := auth.uid();
  affected bigint;
begin
  if v_memo_user_id is null then raise exception 'Authentication required'; end if;
  perform pg_advisory_xact_lock(hashtextextended(v_memo_user_id::text, 0));
  insert into public.memo_vaults(user_id,salt,key_check)
    values(v_memo_user_id,payload->>'salt',payload->>'check');
  update public.decks d set title=e->>'title',description='',emoji='',library_id=null
    from jsonb_array_elements(payload->'decks') e
    where d.user_id=v_memo_user_id and d.id=e->>'id' and d.updated_at=(e->>'updatedAt')::bigint
      and (e->>'title') like 'memo1.%';
  get diagnostics affected = row_count;
  if affected <> (select count(*) from public.decks where user_id=v_memo_user_id)
     or affected is distinct from jsonb_array_length(payload->'decks')
    then raise exception 'Decks changed during encryption'; end if;
  update public.cards c set question=e->>'question',answer='',thumbnail_data_url=null
    from jsonb_array_elements(payload->'cards') e
    where c.user_id=v_memo_user_id and c.id=e->>'id' and c.updated_at=(e->>'updatedAt')::bigint
      and c.image_id is not distinct from (e->>'imageId') and c.deck_id=e->>'deckId'
      and (e->>'question') like 'memo1.%'
      and (c.image_id is null or c.deleted_at is not null or exists (
        select from storage.objects o where o.bucket_id='memo-encrypted'
          and o.name=vault_context.v_memo_user_id::text || '/' || (payload->>'salt') || '/' || c.image_id));
  get diagnostics affected = row_count;
  if affected <> (select count(*) from public.cards where user_id=v_memo_user_id)
     or affected is distinct from jsonb_array_length(payload->'cards')
    then raise exception 'Cards or images changed during encryption'; end if;
end;
$$;
revoke all on function public.enable_memo_vault(jsonb) from public, anon;
grant execute on function public.enable_memo_vault(jsonb) to authenticated;
