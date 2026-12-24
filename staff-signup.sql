-- ============================================================================
-- IFTAR SAEM 15 — volunteer sign-up + team management (admin panel)
-- Run this once in Supabase → SQL Editor AFTER schema.sql / offline-checkpoints.sql.
-- It is safe to run more than once and does not change any existing table.
--
-- How it works:
--   * Anyone can create an Auth account from the app («إنشاء حساب متطوّع»).
--   * The first time that account signs in, the app calls
--     request_iftar_staff_access(...) which creates a PENDING row in
--     iftar_staff (active = false, role = 'volunteer'). Pending accounts can
--     not read or write any association data (all RLS policies check
--     active = true).
--   * An active admin opens «الفريق» in the app and activates / deactivates
--     members and changes their role (admin <-> volunteer).
-- ============================================================================

-- ---------------------------------------------------------------------------
-- 1) Join request: creates a pending staff row for the signed-in user.
--    If the row already exists it just returns its current state.
--    Returns: {"status":"pending"|"active","role":"...","full_name":"..."}
-- ---------------------------------------------------------------------------
create or replace function public.request_iftar_staff_access(p_full_name text default null)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_uid uuid := auth.uid();
  v_row public.iftar_staff;
  v_name text;
begin
  if v_uid is null then
    raise exception 'يلزم تسجيل الدخول أولًا';
  end if;

  select * into v_row from public.iftar_staff where user_id = v_uid;
  if found then
    return jsonb_build_object(
      'status', case when v_row.active then 'active' else 'pending' end,
      'role', v_row.role,
      'full_name', v_row.full_name
    );
  end if;

  v_name := nullif(trim(coalesce(p_full_name, '')), '');
  if v_name is null then
    select nullif(trim(coalesce(raw_user_metadata->>'full_name', '')), '') into v_name
    from auth.users where id = v_uid;
  end if;
  if v_name is null then
    select nullif(split_part(coalesce(email, ''), '@', 1), '') into v_name
    from auth.users where id = v_uid;
  end if;
  v_name := left(coalesce(v_name, 'متطوع'), 120);

  insert into public.iftar_staff (user_id, full_name, role, active)
  values (v_uid, v_name, 'volunteer', false)
  on conflict (user_id) do nothing;

  return jsonb_build_object('status', 'pending', 'role', 'volunteer', 'full_name', v_name);
end;
$func$;

-- ---------------------------------------------------------------------------
-- 2) Team list for admins (active members only can call it).
--    Returns a JSON array: [{user_id,email,full_name,role,active,created_at}]
-- ---------------------------------------------------------------------------
create or replace function public.list_iftar_staff()
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_list jsonb;
begin
  if not exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  ) then
    raise exception 'هذه القائمة متاحة للمسؤولين فقط';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', t.user_id, 'email', t.email, 'full_name', t.full_name,
      'role', t.role, 'active', t.active, 'created_at', t.created_at
    ) order by t.active asc, t.created_at desc), '[]'::jsonb)
  into v_list
  from (
    select s.user_id, s.full_name, s.role, s.active, s.created_at, u.email::text as email
    from public.iftar_staff s
    left join auth.users u on u.id = s.user_id
  ) t;

  return v_list;
end;
$func$;

-- ---------------------------------------------------------------------------
-- 3) Activate / deactivate a team member (admins only, not yourself).
-- ---------------------------------------------------------------------------
create or replace function public.set_iftar_staff_active(p_user_id uuid, p_active boolean)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_row public.iftar_staff;
begin
  if not exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  ) then
    raise exception 'هذه العملية متاحة للمسؤولين فقط';
  end if;
  if p_user_id is null then
    raise exception 'العضو غير محدّد';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'ما تنجّمش توقّف حسابك بنفسك';
  end if;

  update public.iftar_staff
  set active = coalesce(p_active, false)
  where user_id = p_user_id
  returning * into v_row;
  if not found then
    raise exception 'العضو غير موجود';
  end if;

  return jsonb_build_object('user_id', v_row.user_id, 'active', v_row.active, 'role', v_row.role);
end;
$func$;

-- ---------------------------------------------------------------------------
-- 4) Change a team member's role: 'admin' or 'volunteer' (admins only).
-- ---------------------------------------------------------------------------
create or replace function public.set_iftar_staff_role(p_user_id uuid, p_role text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $func$
declare
  v_row public.iftar_staff;
  v_role text := trim(coalesce(p_role, ''));
begin
  if not exists (
    select 1 from public.iftar_staff s
    where s.user_id = auth.uid() and s.active = true and s.role = 'admin'
  ) then
    raise exception 'هذه العملية متاحة للمسؤولين فقط';
  end if;
  if v_role not in ('admin', 'volunteer') then
    raise exception 'الصلاحية غير معروفة';
  end if;
  if p_user_id = auth.uid() then
    raise exception 'ما تنجّمش تبدّل صلاحيتك بنفسك';
  end if;

  update public.iftar_staff
  set role = v_role
  where user_id = p_user_id
  returning * into v_row;
  if not found then
    raise exception 'العضو غير موجود';
  end if;

  return jsonb_build_object('user_id', v_row.user_id, 'active', v_row.active, 'role', v_row.role);
end;
$func$;

-- ---------------------------------------------------------------------------
-- 5) Permissions: only signed-in accounts can call these functions, and every
--    admin-only check is repeated inside the function body.
-- ---------------------------------------------------------------------------
revoke all on function public.request_iftar_staff_access(text) from public;
revoke all on function public.list_iftar_staff() from public;
revoke all on function public.set_iftar_staff_active(uuid, boolean) from public;
revoke all on function public.set_iftar_staff_role(uuid, text) from public;

grant execute on function public.request_iftar_staff_access(text) to authenticated;
grant execute on function public.list_iftar_staff() to authenticated;
grant execute on function public.set_iftar_staff_active(uuid, boolean) to authenticated;
grant execute on function public.set_iftar_staff_role(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- After running this file:
--   * Make sure you (the owner) already have an active admin row in iftar_staff
--     (see README: «إضافة حساب الدخول إلى فريق التوزيع»).
--   * A volunteer creates an account from the login screen
--     («إنشاء حساب متطوّع»), confirms the e-mail if Supabase asks for it,
--     then signs in once → their request appears in «الفريق» on your account.
--   * Activate them from «الفريق» → «تفعيل». They can now sign in and work.
-- ============================================================================
