-- ============================================================================
-- IFTAR SAEM 15 — donation receipts + offline sync
-- Run this once in Supabase → SQL Editor on an existing database that already
-- has the tables/functions from iftar/schema.sql (iftar_staff, …).
-- It is safe to run more than once. No existing table is modified.
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Donations received from donors (one row = one printed receipt)
--    - id is generated on the device, so a retry never creates a duplicate.
--    - photo_data is a small JPEG (data URL, ~100–250 KB) captured on the phone.
--      It is optional; receipts without a photo work the same way.
-- ---------------------------------------------------------------------------
create table if not exists public.iftar_donations (
  id uuid primary key,
  receipt_no text not null,
  donor_name text not null,
  donor_phone text,
  donation_type text not null default 'cash'
    check (donation_type in ('cash', 'food', 'clothes', 'supplies', 'other')),
  amount numeric(12, 3),
  description text,
  photo_data text,
  donated_at timestamptz not null default now(),
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  constraint iftar_donations_receipt_no_uidx unique (receipt_no),
  constraint iftar_donations_donor_name_check check (length(trim(donor_name)) > 0),
  constraint iftar_donations_amount_check check (amount is null or amount >= 0),
  constraint iftar_donations_cash_amount_check check (donation_type <> 'cash' or amount > 0),
  constraint iftar_donations_inkind_desc_check check (donation_type = 'cash' or length(trim(coalesce(description, ''))) > 0),
  constraint iftar_donations_photo_size_check check (photo_data is null or length(photo_data) <= 650000)
);

create index if not exists iftar_donations_donated_at_idx on public.iftar_donations(donated_at desc);
create index if not exists iftar_donations_type_idx on public.iftar_donations(donation_type);

alter table public.iftar_donations enable row level security;

drop policy if exists iftar_donations_staff_select on public.iftar_donations;
create policy iftar_donations_staff_select on public.iftar_donations
for select to authenticated using (
  exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

drop policy if exists iftar_donations_staff_insert on public.iftar_donations;
create policy iftar_donations_staff_insert on public.iftar_donations
for insert to authenticated with check (
  created_by = auth.uid()
  and exists (select 1 from public.iftar_staff s where s.user_id = auth.uid() and s.active = true)
);

grant select, insert on public.iftar_donations to authenticated;

-- ---------------------------------------------------------------------------
-- 2) Idempotent donation + receipt save used by the offline app
--    - Retrying the same p_id returns the stored row instead of a copy.
--    - p_created_at keeps the real moment the receipt was issued on the device.
--    - Validation mirrors the app: cash needs an amount, in-kind needs a
--      description, photos are capped at 650,000 characters (data URL).
-- ---------------------------------------------------------------------------
create or replace function public.record_iftar_donation_offline(
  p_id uuid,
  p_receipt_no text,
  p_donor_name text,
  p_donor_phone text,
  p_donation_type text,
  p_amount numeric default null,
  p_description text default null,
  p_photo text default null,
  p_created_at timestamptz default now()
)
returns public.iftar_donations
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_staff boolean;
  v_existing public.iftar_donations;
  v_type text := coalesce(nullif(trim(coalesce(p_donation_type, '')), ''), 'cash');
  v_receipt text := nullif(trim(coalesce(p_receipt_no, '')), '');
  v_row public.iftar_donations;
begin
  if p_id is null then
    raise exception 'معرّف التبرع غير صالح';
  end if;

  select exists (
    select 1 from public.iftar_staff where user_id = auth.uid() and active = true
  ) into v_staff;
  if not v_staff then
    raise exception 'حسابك غير مفعّل لتسجيل التبرعات';
  end if;

  -- Idempotency: the same device retry returns the already-saved receipt.
  select * into v_existing from public.iftar_donations where id = p_id;
  if found then
    if v_existing.created_by is distinct from auth.uid() then
      raise exception 'معرّف التبرع مستخدم مسبقًا';
    end if;
    return v_existing;
  end if;

  if nullif(trim(coalesce(p_donor_name, '')), '') is null then
    raise exception 'اسم المتبرع إجباري';
  end if;
  if length(trim(p_donor_name)) > 120 then
    raise exception 'اسم المتبرع طويل جدًا';
  end if;
  if v_type not in ('cash', 'food', 'clothes', 'supplies', 'other') then
    raise exception 'نوع التبرع غير معروف';
  end if;
  if p_amount is not null and (p_amount < 0 or p_amount >= 1000000000) then
    raise exception 'المبلغ غير صالح';
  end if;
  if v_type = 'cash' and (p_amount is null or p_amount <= 0) then
    raise exception 'المبلغ المستلم إجباري في التبرع النقدي';
  end if;
  if v_type <> 'cash' and nullif(trim(coalesce(p_description, '')), '') is null then
    raise exception 'وصف التبرع إجباري للتبرعات العينية';
  end if;
  if p_photo is not null and length(p_photo) > 650000 then
    raise exception 'الصورة كبيرة جدًا';
  end if;
  if p_photo is not null and p_photo not like 'data:image/%' then
    raise exception 'صيغة الصورة غير صالحة';
  end if;

  if v_receipt is null then
    v_receipt := 'REC-' || to_char(least(coalesce(p_created_at, now()), now()), 'YYMMDD') || '-' || upper(substr(replace(p_id::text, '-', ''), 1, 6));
  end if;
  if exists (select 1 from public.iftar_donations where receipt_no = v_receipt) then
    raise exception 'رقم الوصل مستخدم مسبقًا. أعد حفظ التبرع ليُولَّد رقم جديد.';
  end if;

  insert into public.iftar_donations
    (id, receipt_no, donor_name, donor_phone, donation_type, amount, description, photo_data, donated_at, created_by)
  values
    (p_id, v_receipt, trim(p_donor_name), nullif(trim(coalesce(p_donor_phone, '')), ''), v_type,
     round(p_amount, 3), nullif(trim(coalesce(p_description, '')), ''), p_photo,
     least(coalesce(p_created_at, now()), now()), auth.uid())
  returning * into v_row;

  return v_row;
end;
$func$;

revoke all on function public.record_iftar_donation_offline(uuid, text, text, text, text, numeric, text, text, timestamptz) from public;
grant execute on function public.record_iftar_donation_offline(uuid, text, text, text, text, numeric, text, text, timestamptz) to authenticated;

-- ---------------------------------------------------------------------------
-- After running this file:
--   * Reload the web app and open «التبرعات» → «تسجيل تبرع وإصدار وصل».
--   * Set the association's real details from «معلومات الجمعية» so they print
--     on every receipt (name, address, phone, e-mail, registration number).
--   * Donations appear in Table Editor → iftar_donations, with their receipt
--     number, amount, description and photo.
-- ============================================================================
