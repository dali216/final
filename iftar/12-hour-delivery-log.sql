-- Run once in Supabase SQL Editor.
-- Existing app tables: public.profiles and public.iftar_people.

create table if not exists public.iftar_delivery_log (
 id bigint generated always as identity primary key,
 person_id uuid not null references public.iftar_people(id) on delete cascade,
 quantity integer not null check (quantity > 0),
 delivered_at timestamptz not null default now(),
 delivered_by uuid references auth.users(id)
);

alter table public.iftar_delivery_log enable row level security;
drop policy if exists "iftar delivery log admin read" on public.iftar_delivery_log;
create policy "iftar delivery log admin read" on public.iftar_delivery_log
 for select to authenticated using (
  exists(select 1 from public.profiles p where p.id=auth.uid() and p.role='admin')
 );
drop policy if exists "iftar delivery log admin insert" on public.iftar_delivery_log;
create policy "iftar delivery log admin insert" on public.iftar_delivery_log
 for insert to authenticated with check (
  delivered_by=auth.uid() and exists(select 1 from public.profiles p where p.id=auth.uid() and p.role='admin')
 );

-- Server-side protection: a second handover cannot be saved within 12 hours.
create or replace function public.iftar_enforce_12h_delivery()
returns trigger language plpgsql security definer set search_path=public as $$
begin
 if new.last_delivery_at is distinct from old.last_delivery_at
    and old.last_delivery_at is not null
    and old.last_delivery_at > now() - interval '12 hours' then
   raise exception 'هذا المنتفع تسلّم خلال آخر 12 ساعة. لا يمكن تسجيل تسليم جديد الآن.';
 end if;
 return new;
end;
$$;
drop trigger if exists iftar_delivery_12h_guard on public.iftar_people;
create trigger iftar_delivery_12h_guard
before update of last_delivery_at on public.iftar_people
for each row execute function public.iftar_enforce_12h_delivery();
