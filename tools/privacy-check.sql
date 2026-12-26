-- Exercise both generations of sync with throwaway users in the CI fixture.
begin;
insert into auth.users values ('00000000-0000-4000-8000-000000000001'),('00000000-0000-4000-8000-000000000002');
insert into public.profiles(user_id,telegram_id) select id, row_number() over () from auth.users;
set local role authenticated;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000001';
select public.sync_push('{"decks":[{"id":"d","title":"sample","createdAt":1,"updatedAt":1}],"cards":[{"id":"c","deckId":"d","question":"sample","answer":"demo","imageId":"i","createdAt":1,"updatedAt":1}],"settings":{"updatedAt":1,"value":{}}}');
do $$
begin
  assert public.sync_pull(null)->'cards'->0->>'answer' = 'demo';
  begin
    perform public.enable_memo_vault('{"salt":"aaaaaaaaaaaaaaaaaaaaaa","check":"memo1.test","decks":[],"cards":[]}');
    raise exception 'Partial migration accepted';
  exception when raise_exception then
    if sqlerrm <> 'Decks changed during encryption' then raise; end if;
  end;
  assert not exists (select from public.memo_vaults);
  assert (select question from public.cards)='sample';
end; $$;
-- The production Storage table also has owner_id. Test activation and later
-- uploads against that schema, including a failed activation before the file exists.
do $$
begin
  begin
    perform public.enable_memo_vault('{"salt":"aaaaaaaaaaaaaaaaaaaaaa","check":"memo1.test","decks":[{"id":"d","title":"memo1.deck","updatedAt":1}],"cards":[{"id":"c","deckId":"d","imageId":"i","updatedAt":1,"question":"memo1.card"}]}');
    raise exception 'Activation without a verified image succeeded';
  exception when raise_exception then
    if sqlerrm <> 'Cards or images changed during encryption' then raise; end if;
  end;
  assert not exists (select from public.memo_vaults);
  assert (select title from public.decks)='sample';
  assert (select question from public.cards)='sample';
end; $$;
insert into storage.objects(bucket_id,name,owner_id) values
('memo-encrypted',auth.uid()::text||'/aaaaaaaaaaaaaaaaaaaaaa/i',auth.uid()::text),
('memo-encrypted',auth.uid()::text||'/aaaaaaaaaaaaaaaaaaaaaa/i2',auth.uid()::text);
select public.enable_memo_vault('{"salt":"aaaaaaaaaaaaaaaaaaaaaa","check":"memo1.test","decks":[{"id":"d","title":"memo1.deck","updatedAt":1}],"cards":[{"id":"c","deckId":"d","imageId":"i","updatedAt":1,"question":"memo1.card"}]}');
select public.sync_push('{"vaultSalt":"aaaaaaaaaaaaaaaaaaaaaa","cards":[{"id":"c2","deckId":"d","question":"memo1.more","imageId":"i2","createdAt":2,"updatedAt":2}]}');
do $$
begin
  delete from storage.objects where bucket_id='memo-encrypted';
  assert (select count(*) from storage.objects)=2;
  assert (select image_id from public.cards where id='c2')='i2';
  begin
    perform public.sync_push('{"vaultSalt":"aaaaaaaaaaaaaaaaaaaaaa","cards":[{"id":"c3","deckId":"d","question":"memo1.more","imageId":"missing","createdAt":3,"updatedAt":3}]}');
    raise exception 'Missing image accepted';
  exception when raise_exception then
    if sqlerrm <> 'Image not saved' then raise; end if;
  end;
  assert public.memo_order_pull('{}')='[]'::jsonb;
  assert jsonb_array_length(public.sync_pull(null)->'cards')=2;
  assert (select count(*) from public.cards where question like 'memo1.%' and answer='')=2;
  begin
    perform public.sync_push('{"replaceAll":true}');
    raise exception 'Old client must not clear protected data';
  exception when raise_exception then
    if sqlerrm not like 'Vault state changed%' then raise; end if;
  end;
end; $$;
do $$
declare
  op uuid[] := array['10000000-0000-4000-8000-000000000001'::uuid];
  replay jsonb;
begin
  assert (public.memo_order_push('all',0,'memo1.one',op,'aaaaaaaaaaaaaaaaaaaaaa')->>'accepted')::boolean;
  replay := public.memo_order_push('all',0,'memo1.two',op,'aaaaaaaaaaaaaaaaaaaaaa');
  assert replay->>'accepted'='false' and replay->>'sealed'='memo1.one';
  assert replay->'seen' = to_jsonb(op);
  assert jsonb_array_length(public.memo_order_pull('{}'))=1;
  assert jsonb_array_length(public.memo_order_pull('{"all":1}'))=0;
  assert public.memo_order_push('deck/d',0,'memo1.deck',op,'aaaaaaaaaaaaaaaaaaaaaa')->>'revision'='1';
end; $$;
set local request.jwt.claim.sub='00000000-0000-4000-8000-000000000002';
do $$
begin
  assert public.memo_order_pull('{}')='[]'::jsonb;
  assert jsonb_array_length(public.sync_pull(null)->'cards')=0;
  assert not exists (select from public.decks);
  assert not exists (select from public.cards);
  assert not exists (select from public.memo_vaults);
  assert not exists (select from storage.objects);
  assert not has_column_privilege('public.profiles','telegram_id','update');
end; $$;
set local role anon;
do $$
begin
  assert not exists (select from public.cards);
  assert not exists (select from public.decks);
  assert not exists (select from storage.objects);
  assert not has_function_privilege('public.memo_order_pull(jsonb)','execute');
  assert not has_function_privilege('public.sync_pull(bigint)','execute');
  assert not has_function_privilege('public.sync_push(jsonb)','execute');
  assert not has_function_privilege('public.enable_memo_vault(jsonb)','execute');
end; $$;
rollback;
