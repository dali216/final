-- IFTAR SAEM 15 - beneficiary coordinates and staff read access
alter table public.iftar_people
  add column if not exists lat double precision,
  add column if not exists lng double precision;

do $$
begin
  if not exists (select 1 from pg_constraint where conname='iftar_people_lat_check') then
    alter table public.iftar_people add constraint iftar_people_lat_check
      check (lat is null or lat between -90 and 90);
  end if;
  if not exists (select 1 from pg_constraint where conname='iftar_people_lng_check') then
    alter table public.iftar_people add constraint iftar_people_lng_check
      check (lng is null or lng between -180 and 180);
  end if;
end $$;

create index if not exists iftar_people_coordinates_idx
  on public.iftar_people(lat, lng)
  where lat is not null and lng is not null;

-- Active distribution staff can read beneficiary records for QR scanning and the map.
drop policy if exists iftar_people_active_staff_select on public.iftar_people;
create policy iftar_people_active_staff_select
  on public.iftar_people for select to authenticated
  using (
    exists (
      select 1 from public.iftar_staff s
      where s.user_id = auth.uid() and s.active = true
    )
  );

-- Keep the admin dashboard and existing admin RLS checks in sync with staff role.
update public.profiles p
set role = 'admin'
from public.iftar_staff s
where s.user_id = p.id
  and s.active = true
  and s.role = 'admin';
