-- ============================================================================
-- IFTAR SAEM 15 — offline sync + GPS handover checkpoints
-- Run this once in Supabase → SQL Editor on an existing database that already
-- has the tables/functions from iftar/schema.sql (iftar_staff, iftar_people,
-- iftar_qr_pool, iftar_delivery_log, register_iftar_person, record_iftar_delivery).
-- It is safe to run more than once.
-- ============================================================================

create extension if not exists pgcrypto;

-- ---------------------------------------------------------------------------
-- 1) Delivery log: store the device operation id and the captured checkpoint
-- ---------------------------------------------------------------------------
alter table public.iftar_delivery_log add column if not exists client_id uuid;
alter table public.iftar_delivery_log add column if not exists lat double precision;
alter table public.iftar_delivery_log add column if not exists lng double precision;
alter table public.iftar_delivery_log add column if not exists accuracy double precision;
alter table public.iftar_delivery_log add column if not exists checkpoint_label text;
alter table public.iftar_delivery_log add column if not exists source text;

create unique index if not exists iftar_delivery_log_client_id_uidx
  on public.iftar_delivery_log(client_id) where client_id is not null;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'iftar_delivery_log_lat_check') then
    alter table public.iftar_delivery_log add constraint iftar_delivery_log_lat_check
      check (lat is null or lat between -90 and 90);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'iftar_delivery_log_lng_check') then
    alter table public.iftar_delivery_log add constraint iftar_delivery_log_lng_check
      check (lng is null or lng between -180 and 180);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'iftar_delivery_log_accuracy_check') then
    alter table public.iftar_delivery_log add constraint iftar_delivery_log_accuracy_check
      check (accuracy is null or accuracy >= 0);
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- 2) Checkpoints: one row for every meal handover location
-- ---------------------------------------------------------------------------
create table if not exists public.iftar_checkpoints (
  id uuid primary key,
  person_id uuid not null references public.iftar_people(id) on delete cascade,
  person_name text not null,
  quantity integer not null check (quantity > 0),
  lat double precision,
  lng double precision,
  accuracy double precision,
  recorded_at timestamptz not null default now(),
  label text,
  kind text not null default 'meal_handover' check (kind in ('meal_handover', 'delivery', 'pickup', 'checkpoint')),
  source text,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint iftar_checkpoints_lat_check check (lat is null or lat between -90 and 90),
  constraint iftar_checkpoints_lng_check check (lng is null or lng between -180 and 180),
  constraint iftar_checkpoints_pair_check check ((lat is null) = (lng is null)),
  constraint iftar_checkpoints_accuracy_check check (accuracy is null or accuracy >= 0)
);

create index if not exists iftar_checkpoints_recorded_at_idx on public.iftar_checkpoints(recorded_at desc);
create index if not exists iftar_checkpoints_person_idx on public.iftar_checkpoints(person_id, recorded_at desc);

alter table public.iftar_checkpoints enable row level security;

drop policy if exists iftar_checkpoints_staff_select on public.iftar_checkpoints;
create policy iftar_checkpoints_staff_select on public.iftar_checkpoints
for select to authenticated using (
  exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

drop policy if exists iftar_checkpoints_staff_insert on public.iftar_checkpoints;
create policy iftar_checkpoints_staff_insert on public.iftar_checkpoints
for insert to authenticated with check (
  created_by = auth.uid()
  and exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

grant select, insert on public.iftar_checkpoints to authenticated;

-- ---------------------------------------------------------------------------
-- 3) Idempotent registration for the offline app
--    - p_id is generated on the device, so a retry never creates a duplicate.
--    - p_qr_payload is a locally generated QR (used while offline). When it is
--      null/empty the server assigns the next unused preprinted QR card.
--    - p_created_at keeps the real registration time from the device.
-- ---------------------------------------------------------------------------
create or replace function public.register_iftar_person_offline(
  p_id uuid,
  p_qr_payload text,
  p_full_name text,
  p_phone text,
  p_meals_allocated integer,
  p_zone text,
  p_created_at timestamptz default now()
)
returns public.iftar_people
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_staff boolean;
  v_code text;
  v_requested text := nullif(trim(coalesce(p_qr_payload, '')), '');
  v_person public.iftar_people;
begin
  if p_id is null then
    raise exception 'معرّف المستفيد غير صالح';
  end if;

  select exists (
    select 1 from public.iftar_staff where user_id = auth.uid() and active = true
  ) into v_staff;
  if not v_staff then
    raise exception 'حسابك غير مفعّل للتسجيل';
  end if;

  -- Idempotency: the same device retry returns the already-created person.
  select * into v_person from public.iftar_people where id = p_id;
  if found then
    if v_person.created_by is distinct from auth.uid() then
      raise exception 'معرّف المستفيد مستخدم مسبقًا';
    end if;
    return v_person;
  end if;

  if nullif(trim(coalesce(p_full_name, '')), '') is null then
    raise exception 'اسم المستفيد إجباري';
  end if;
  if p_meals_allocated is null or p_meals_allocated < 1 or p_meals_allocated > 5000 then
    raise exception 'عدد الوجبات غير صالح';
  end if;

  if v_requested is not null then
    if exists (select 1 from public.iftar_people where qr_payload = v_requested) then
      raise exception 'رمز QR مستخدم مسبقًا. أعد حفظ المستفيد ليُولَّد رمز جديد.';
    end if;
    v_code := v_requested;
  else
    select qr_payload into v_code
      from public.iftar_qr_pool
     where person_id is null
     order by sort_order
     for update skip locked
     limit 1;
    if v_code is null then
      raise exception 'انتهت رموز QR الجاهزة. أضف دفعة جديدة من الرموز.';
    end if;
  end if;

  insert into public.iftar_people
    (id, qr_payload, full_name, phone, meals_allocated, meals_delivered, zone, created_by, created_at)
  values
    (p_id, v_code, trim(p_full_name), nullif(trim(coalesce(p_phone, '')), ''), p_meals_allocated, 0,
     nullif(trim(coalesce(p_zone, '')), ''), auth.uid(), least(coalesce(p_created_at, now()), now()))
  returning * into v_person;

  -- If the supplied QR came from the printed card pool, reserve it too.
  update public.iftar_qr_pool
     set person_id = v_person.id, assigned_at = now()
   where qr_payload = v_code and person_id is null;

  return v_person;
end;
$func$;

revoke all on function public.register_iftar_person_offline(uuid, text, text, text, integer, text, timestamptz) from public;
grant execute on function public.register_iftar_person_offline(uuid, text, text, text, integer, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- 4) Idempotent delivery + location checkpoint
--    - p_client_id is the device-generated delivery id.
--    - A retry after a lost response returns the current person, never a
--      second delivery.
--    - The 12-hour rule is evaluated against the real handover time
--      (p_delivered_at), while the server date can never be exceeded.
--    - Coordinates are optional (GPS unavailable) but always recorded when
--      supplied. Both coordinates must be present together.
-- ---------------------------------------------------------------------------
create or replace function public.record_iftar_delivery_offline(
  p_client_id uuid,
  p_person_id uuid,
  p_quantity integer,
  p_delivered_at timestamptz default now(),
  p_lat double precision default null,
  p_lng double precision default null,
  p_accuracy double precision default null,
  p_label text default null
)
returns public.iftar_people
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_person public.iftar_people;
  v_staff boolean;
  v_now timestamptz := now();
  v_time timestamptz;
  v_existing public.iftar_delivery_log;
  v_label text;
begin
  if p_client_id is null then
    raise exception 'معرّف عملية التسليم غير صالح';
  end if;

  select exists (
    select 1 from public.iftar_staff where user_id = auth.uid() and active = true
  ) into v_staff;
  if not v_staff then
    raise exception 'حسابك غير مفعّل للتوزيع';
  end if;

  -- Idempotency: this device operation was already saved.
  select * into v_existing from public.iftar_delivery_log where client_id = p_client_id;
  if found then
    select * into v_person from public.iftar_people where id = v_existing.person_id;
    return v_person;
  end if;

  if p_person_id is null then
    raise exception 'المستفيد غير موجود';
  end if;
  if p_quantity is null or p_quantity < 1 then
    raise exception 'الكمية غير صالحة';
  end if;
  if (p_lat is null) <> (p_lng is null) then
    raise exception 'إحداثيات الموقع غير مكتملة';
  end if;
  if p_lat is not null and (p_lat < -90 or p_lat > 90) then
    raise exception 'خط عرض الموقع غير صالح';
  end if;
  if p_lng is not null and (p_lng < -180 or p_lng > 180) then
    raise exception 'خط طول الموقع غير صالح';
  end if;
  if p_accuracy is not null and p_accuracy < 0 then
    raise exception 'دقة الموقع غير صالحة';
  end if;

  v_time := least(coalesce(p_delivered_at, v_now), v_now);

  select * into v_person from public.iftar_people where id = p_person_id for update;
  if not found then
    raise exception 'المستفيد غير موجود';
  end if;

  if v_person.last_delivery_at is not null
     and v_person.last_delivery_at > v_time - interval '12 hours' then
    raise exception 'تم تسجيل تسليم خلال آخر 12 ساعة';
  end if;
  if v_person.last_delivery_at is not null and v_time < v_person.last_delivery_at then
    raise exception 'يوجد تسليم أحدث مسجّل لهذا المستفيد. حدّث البيانات قبل إعادة المحاولة.';
  end if;
  if v_person.meals_delivered + p_quantity > v_person.meals_allocated then
    raise exception 'الكمية تتجاوز الرصيد المتبقي';
  end if;

  update public.iftar_people
     set meals_delivered = meals_delivered + p_quantity,
         last_delivery_at = v_time
   where id = p_person_id
  returning * into v_person;

  v_label := coalesce(nullif(trim(coalesce(p_label, '')), ''), nullif(trim(coalesce(v_person.zone, '')), ''), 'نقطة استلام الوجبة');

  insert into public.iftar_delivery_log
    (client_id, person_id, quantity, delivered_at, delivered_by, lat, lng, accuracy, checkpoint_label, source)
  values
    (p_client_id, p_person_id, p_quantity, v_time, auth.uid(), p_lat, p_lng, p_accuracy, v_label, 'offline-sync');

  insert into public.iftar_checkpoints
    (id, person_id, person_name, quantity, lat, lng, accuracy, recorded_at, label, kind, source, created_by)
  values
    (p_client_id, p_person_id, v_person.full_name, p_quantity, p_lat, p_lng, p_accuracy, v_time, v_label, 'meal_handover', 'offline-sync', auth.uid())
  on conflict (id) do nothing;

  return v_person;
end;
$func$;

revoke all on function public.record_iftar_delivery_offline(uuid, uuid, integer, timestamptz, double precision, double precision, double precision, text) from public;
grant execute on function public.record_iftar_delivery_offline(uuid, uuid, integer, timestamptz, double precision, double precision, double precision, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5) Keep the original 12-hour trigger in place if it was already installed.
--    (The SQL above also enforces the rule when the trigger is absent.)
-- ---------------------------------------------------------------------------
-- After running this file:
--   * Reload the web app.
--   * Existing pending offline operations will sync automatically.
--   * New checkpoints appear in Table Editor → iftar_checkpoints.
-- ============================================================================
