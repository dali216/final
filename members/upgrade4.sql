-- Automatic activation for new volunteers and admin account
alter table public.rk_members
  alter column role set default 'member';

update public.rk_members
set role = 'member'
where role = 'pending';

update public.rk_members
set role = 'admin'
where id = '53b1c376-e163-4a50-aa8d-aff183e7508b';
