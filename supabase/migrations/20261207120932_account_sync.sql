-- Sync de conta do Lira (tabela de itens + RPC de escrita).
--
-- Idempotente: pode ser reaplicada sem erro e sem apagar dados
-- (create ... if not exists, drop policy if exists antes de recriar,
-- create or replace function). Se uma aplicação parcial antiga deixou
-- a tabela sem alguma coluna/PK/FK, os guardas abaixo completam.
--
create table if not exists public.lira_account_items (
  owner_id uuid not null references auth.users(id) on delete cascade,
  item_key text not null check (length(item_key) between 1 and 520),
  revision uuid not null default gen_random_uuid(),
  payload jsonb check (payload is null or jsonb_typeof(payload) = 'object'),
  primary key (owner_id, item_key)
);

-- Convergência para aplicação parcial antiga: completa o que faltar.
alter table public.lira_account_items
  add column if not exists owner_id uuid,
  add column if not exists item_key text,
  add column if not exists revision uuid default gen_random_uuid(),
  add column if not exists payload jsonb;
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.lira_account_items'::regclass and contype = 'p'
  ) then
    alter table public.lira_account_items
      add primary key (owner_id, item_key);
  end if;
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.lira_account_items'::regclass and contype = 'f'
      and conkey = array[
        (select attnum from pg_attribute
         where attrelid = 'public.lira_account_items'::regclass
           and attname = 'owner_id')
      ]::smallint[]
  ) then
    alter table public.lira_account_items
      add foreign key (owner_id) references auth.users(id) on delete cascade;
  end if;
end $$;

alter table public.lira_account_items enable row level security;
revoke all on table public.lira_account_items from public, anon, authenticated;
grant select, insert, update on table public.lira_account_items to authenticated;

drop policy if exists lira_read_own_items on public.lira_account_items;
create policy lira_read_own_items on public.lira_account_items
  for select to authenticated using (owner_id = (select auth.uid()));
drop policy if exists lira_insert_own_items on public.lira_account_items;
create policy lira_insert_own_items on public.lira_account_items
  for insert to authenticated with check (owner_id = (select auth.uid()));
drop policy if exists lira_update_own_items on public.lira_account_items;
create policy lira_update_own_items on public.lira_account_items
  for update to authenticated using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- A null payload records a deletion so offline clients can receive it later.
create or replace function public.lira_write_account_item(
  p_owner uuid, p_key text, p_revision uuid, p_payload jsonb
) returns uuid
language plpgsql security invoker set search_path = ''
as $$
declare next_revision uuid;
begin
  if auth.uid() is null or auth.uid() is distinct from p_owner then
    raise insufficient_privilege;
  end if;
  if p_revision is null then
    insert into public.lira_account_items (owner_id, item_key, payload)
    values (p_owner, p_key, p_payload)
    on conflict (owner_id, item_key) do nothing
    returning revision into next_revision;
  else
    update public.lira_account_items
    set payload = p_payload, revision = gen_random_uuid()
    where owner_id = p_owner and item_key = p_key and revision = p_revision
    returning revision into next_revision;
  end if;
  return next_revision;
end;
$$;

revoke execute on function public.lira_write_account_item(uuid, text, uuid, jsonb) from public, anon;
grant execute on function public.lira_write_account_item(uuid, text, uuid, jsonb) to authenticated;
