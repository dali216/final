-- IFTAR SAEM 15 — volunteer live location tracking
create table if not exists public.rk_live_locations (
  member_id uuid primary key references public.rk_members(id) on delete cascade,
  shift_id bigint references public.rk_shifts(id) on delete set null,
  lat double precision,
  lng double precision,
  accuracy double precision,
  active boolean not null default false,
  started_at timestamptz,
  updated_at timestamptz not null default now(),
  ended_at timestamptz,
  constraint rk_live_location_lat_check check (lat is null or (lat between -90 and 90)),
  constraint rk_live_location_lng_check check (lng is null or (lng between -180 and 180))
);

create index if not exists rk_live_locations_active_idx
  on public.rk_live_locations(active) where active = true;

alter table public.rk_live_locations enable row level security;

drop policy if exists rk_live_locations_select_own_or_admin on public.rk_live_locations;
create policy rk_live_locations_select_own_or_admin
  on public.rk_live_locations for select to authenticated
  using (member_id = auth.uid() or rk_role() = 'admin');

drop policy if exists rk_live_locations_insert_own on public.rk_live_locations;
create policy rk_live_locations_insert_own
  on public.rk_live_locations for insert to authenticated
  with check (member_id = auth.uid() and rk_role() in ('member','admin'));

drop policy if exists rk_live_locations_update_own on public.rk_live_locations;
create policy rk_live_locations_update_own
  on public.rk_live_locations for update to authenticated
  using (member_id = auth.uid() or rk_role() = 'admin')
  with check (member_id = auth.uid() or rk_role() = 'admin');

-- Enable Supabase Realtime for this table when the default publication exists.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      execute 'alter publication supabase_realtime add table public.rk_live_locations';
    exception when duplicate_object then
      null;
    end;
  end if;
end $$;
