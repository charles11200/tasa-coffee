-- Sign in by role (Admin / Cashier / Barista) + PIN instead of picking a name.
-- The PIN identifies the person inside the chosen role, so PINs must be unique within a role.
-- Wrong PINs are counted per role: 5 in a row lock that role's sign-in for 2 minutes.

create table if not exists public.signin_guard (
  role text primary key,
  failed int not null default 0,
  locked_until timestamptz
);
alter table public.signin_guard enable row level security;
revoke all on public.signin_guard from anon, authenticated;

create or replace function public.pos_auth(p_token uuid, p_roles text[] default null)
returns public.staff
language plpgsql security definer set search_path = '' as $$
declare s public.staff;
begin
  select st.* into s
    from public.staff_sessions ss join public.staff st on st.id = ss.staff_id
   where ss.token = p_token and ss.expires_at > now() and st.is_active;
  if not found then
    raise exception 'SESSION_EXPIRED' using hint = 'Sign in again.';
  end if;
  if p_roles is not null and not (s.role = any (p_roles)) then
    raise exception 'Only an admin can do this.';
  end if;
  return s;
end $$;

-- Roles that have at least one active staff member (for the sign-in buttons).
create or replace function public.pos_roles()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'shop_name', (select value from public.app_settings where key = 'shop_name'),
    'roles', coalesce((select jsonb_agg(role order by case role when 'manager' then 0 when 'cashier' then 1 else 2 end)
                         from (select distinct role from public.staff where is_active) r), '[]'::jsonb));
$$;

create or replace function public.pos_sign_in_role(p_role text, p_pin text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare g public.signin_guard; s public.staff; t uuid; secs int;
begin
  if p_role is null or p_role not in ('manager', 'cashier', 'barista') then
    return jsonb_build_object('ok', false, 'error', 'Pick your role first.');
  end if;
  delete from public.staff_sessions where expires_at < now();
  insert into public.signin_guard (role) values (p_role) on conflict do nothing;
  select * into g from public.signin_guard where role = p_role for update;
  if g.locked_until is not null and g.locked_until > now() then
    secs := ceil(extract(epoch from g.locked_until - now()));
    return jsonb_build_object('ok', false, 'error', format('Too many wrong PINs. Try again in %s seconds.', secs));
  end if;

  if p_pin ~ '^\d{4}$' then
    select * into s from public.staff
     where role = p_role and is_active and pin_hash = extensions.crypt(p_pin, pin_hash)
     limit 1;
  end if;

  if s.id is null then
    update public.signin_guard
       set failed = case when failed + 1 >= 5 then 0 else failed + 1 end,
           locked_until = case when failed + 1 >= 5 then now() + interval '2 minutes' else null end
     where role = p_role;
    return jsonb_build_object('ok', false, 'error',
      case when g.failed + 1 >= 5 then 'Too many wrong PINs. Sign-in is locked for 2 minutes.'
           else format('Wrong PIN. %s tries left.', 5 - (g.failed + 1)) end);
  end if;

  update public.signin_guard set failed = 0, locked_until = null where role = p_role;
  insert into public.staff_sessions (staff_id) values (s.id) returning token into t;
  return jsonb_build_object('ok', true, 'token', t, 'staff', public.pos_staff_json(s));
end $$;

-- Staff editing: a PIN must be unique inside its role, and changing someone's role needs a new PIN.
create or replace function public.pos_save_staff(p_token uuid, p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare me public.staff; v_id uuid := nullif(p ->> 'id', '')::uuid; v_pin text := nullif(p ->> 'pin', '');
        v_role text := p ->> 'role'; v_active boolean := coalesce((p ->> 'is_active')::boolean, true);
        old_role text;
        role_name text := case p ->> 'role' when 'manager' then 'Admin' when 'cashier' then 'Cashier' else 'Barista' end;
begin
  me := public.pos_auth(p_token, array['manager']);
  if length(trim(coalesce(p ->> 'name', ''))) = 0 then raise exception 'Enter a name.'; end if;
  if v_role is null or v_role not in ('cashier', 'barista', 'manager') then raise exception 'Choose a role.'; end if;
  if v_pin is not null and v_pin !~ '^\d{4}$' then raise exception 'The PIN must be exactly 4 digits.'; end if;
  if v_id is not null then
    select role into old_role from public.staff where id = v_id;
    if old_role is distinct from v_role and v_pin is null then
      raise exception 'Set a new PIN when changing someone''s role.';
    end if;
  end if;
  if v_pin is not null and exists (
       select 1 from public.staff
        where role = v_role and is_active and id is distinct from v_id
          and pin_hash = extensions.crypt(v_pin, pin_hash)) then
    raise exception 'Another % already uses that PIN. Pick a different one.', role_name;
  end if;

  if v_id is null then
    if v_pin is null then raise exception 'Set a 4-digit PIN for the new staff member.'; end if;
    insert into public.staff (name, initials, color, role, pin_hash, sort)
    values (trim(p ->> 'name'), upper(left(coalesce(nullif(trim(p ->> 'initials'), ''), left(trim(p ->> 'name'), 2)), 3)),
            coalesce(nullif(p ->> 'color', ''), '#A8501C'), v_role, extensions.crypt(v_pin, extensions.gen_salt('bf')),
            coalesce((select max(sort) + 1 from public.staff), 0));
  else
    if v_id = me.id and (v_role <> 'manager' or not v_active) then
      raise exception 'You cannot remove your own admin access.';
    end if;
    update public.staff
       set name = trim(p ->> 'name'),
           initials = upper(left(coalesce(nullif(trim(p ->> 'initials'), ''), left(trim(p ->> 'name'), 2)), 3)),
           color = coalesce(nullif(p ->> 'color', ''), color), role = v_role, is_active = v_active,
           pin_hash = case when v_pin is null then pin_hash else extensions.crypt(v_pin, extensions.gen_salt('bf')) end
     where id = v_id;
    if not v_active then delete from public.staff_sessions where staff_id = v_id; end if;
  end if;
  if not exists (select 1 from public.staff where role = 'manager' and is_active) then
    raise exception 'Keep at least one active admin.';
  end if;
end $$;

-- The old name-based sign-in is no longer used by the app.
revoke execute on function public.pos_sign_in(uuid, text), public.pos_staff_list() from anon, authenticated;
revoke execute on function public.pos_roles(), public.pos_sign_in_role(text, text) from public;
grant execute on function public.pos_roles(), public.pos_sign_in_role(text, text) to anon, authenticated;
