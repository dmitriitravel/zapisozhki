-- Ciphertexts are opaque to the service. Only the owning account can read or
-- advance an order. Receipts make retry after a lost response idempotent.
create schema if not exists memo_queue;
revoke all on schema memo_queue from public, anon;
grant usage on schema memo_queue to authenticated;
create table memo_queue.orders (
  user_id uuid not null references public.memo_vaults(user_id) on delete cascade,
  scope text not null check (length(scope) between 1 and 150),
  revision bigint not null check (revision > 0),
  sealed text not null check (sealed like 'memo1.%'),
  primary key (user_id, scope)
);
create table memo_queue.receipts (
  user_id uuid not null, scope text not null, operation uuid not null,
  primary key (user_id, scope, operation),
  foreign key (user_id, scope) references memo_queue.orders on delete cascade
);
alter table memo_queue.orders enable row level security;
alter table memo_queue.receipts enable row level security;
revoke all on memo_queue.orders,memo_queue.receipts from public,anon,authenticated;
grant select,insert,update on memo_queue.orders to authenticated;
grant select,insert on memo_queue.receipts to authenticated;
create policy own_order on memo_queue.orders to authenticated
 using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));
create policy own_receipt on memo_queue.receipts to authenticated
 using (user_id=(select auth.uid())) with check (user_id=(select auth.uid()));

create function public.memo_order_pull(versions jsonb)
returns jsonb language sql stable security invoker set search_path='' as $$
 select coalesce(jsonb_agg(jsonb_build_object('scope',o.scope,'revision',o.revision,'sealed',o.sealed)), '[]'::jsonb)
 from memo_queue.orders o
 where o.user_id=auth.uid() and o.revision>coalesce((versions->>o.scope)::bigint,0)
$$;

create function public.memo_order_push(list_key text, base_revision bigint, snapshot text, operations uuid[], vault_salt text)
returns jsonb language plpgsql security invoker set search_path='' as $$
declare
 account uuid := auth.uid();
 current_order memo_queue.orders%rowtype;
 seen uuid[];
begin
 if account is null or not exists (select from public.memo_vaults v where v.user_id=account and v.salt=vault_salt)
 then raise exception 'Vault unavailable'; end if;
 if coalesce(cardinality(operations),0)=0 or base_revision is null then raise exception 'Missing operations'; end if;
 perform pg_advisory_xact_lock(hashtextextended(account::text,0));
 select * into current_order from memo_queue.orders o where o.user_id=account and o.scope=list_key;
 select coalesce(array_agg(r.operation),'{}'::uuid[]) into seen from memo_queue.receipts r
   where r.user_id=account and r.scope=list_key and r.operation=any(operations);
 if coalesce(current_order.revision,0)<>base_revision or cardinality(seen)>0 then
   return jsonb_build_object('accepted',false,'revision',coalesce(current_order.revision,0),
     'sealed',current_order.sealed,'seen',seen);
 end if;
 insert into memo_queue.orders(user_id,scope,revision,sealed)
 values(account,list_key,base_revision+1,snapshot)
 on conflict (user_id,scope) do update set revision=excluded.revision,sealed=excluded.sealed;
 insert into memo_queue.receipts(user_id,scope,operation)
 select distinct account,list_key,op from unnest(operations) op;
 return jsonb_build_object('accepted',true,'revision',base_revision+1);
end $$;
revoke all on function public.memo_order_pull(jsonb),public.memo_order_push(text,bigint,text,uuid[],text) from public,anon;
grant execute on function public.memo_order_pull(jsonb),public.memo_order_push(text,bigint,text,uuid[],text) to authenticated;
