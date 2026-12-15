create table public.lira_account_items (
  owner_id uuid not null references auth.users(id) on delete cascade,
  item_key text not null check (length(item_key) between 1 and 520),
  revision uuid not null default gen_random_uuid(),
  payload jsonb check (payload is null or jsonb_typeof(payload) = 'object'),
  primary key (owner_id, item_key)
);

alter table public.lira_account_items enable row level security;
revoke all on table public.lira_account_items from public, anon, authenticated;
grant select, insert, update on table public.lira_account_items to authenticated;

create policy lira_read_own_items on public.lira_account_items
  for select to authenticated using (owner_id = (select auth.uid()));
create policy lira_insert_own_items on public.lira_account_items
  for insert to authenticated with check (owner_id = (select auth.uid()));
create policy lira_update_own_items on public.lira_account_items
  for update to authenticated using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- A null payload records a deletion so offline clients can receive it later.
create function public.lira_write_account_item(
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
