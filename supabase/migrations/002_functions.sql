-- Tasa Coffee POS — API functions called from the browser with supabase.rpc().
-- Every function except pos_staff_list / pos_sign_in needs a valid session token.

-- ---------- internal helpers (not callable from the browser) ----------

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
    raise exception 'Only a manager can do this.';
  end if;
  return s;
end $$;

create or replace function public.pos_settings_json()
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) from public.app_settings;
$$;

create or replace function public.pos_staff_json(s public.staff)
returns jsonb language sql immutable set search_path = '' as $$
  select jsonb_build_object('id', s.id, 'name', s.name, 'initials', s.initials, 'color', s.color, 'role', s.role);
$$;

create or replace function public.pos_receipt_json(p_order uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', o.id, 'number', o.number, 'type', o.type, 'cup_name', o.cup_name, 'status', o.status,
    'total', o.total, 'vat', o.vat, 'created_at', o.created_at,
    'cashier', st.name,
    'items', (select coalesce(jsonb_agg(jsonb_build_object('name', i.name, 'qty', i.qty, 'unit_price', i.unit_price) order by i.id), '[]'::jsonb)
                from public.order_items i where i.order_id = o.id),
    'payment', (select jsonb_build_object('method', p.method, 'amount_received', p.amount_received, 'change', p.change,
                                          'reference', p.reference, 'paid_at', p.paid_at)
                  from public.payments p where p.order_id = o.id),
    'settings', public.pos_settings_json())
  from public.orders o left join public.staff st on st.id = o.cashier_id
  where o.id = p_order;
$$;

-- ---------- sign in / out ----------

create or replace function public.pos_staff_list()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'shop_name', (select value from public.app_settings where key = 'shop_name'),
    'staff', coalesce((select jsonb_agg(public.pos_staff_json(s) order by s.sort, s.name)
                         from public.staff s where s.is_active), '[]'::jsonb));
$$;

create or replace function public.pos_sign_in(p_staff uuid, p_pin text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.staff; t uuid; mins int;
begin
  delete from public.staff_sessions where expires_at < now();
  select * into s from public.staff where id = p_staff and is_active for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'That staff member was not found.');
  end if;
  if s.locked_until is not null and s.locked_until > now() then
    mins := ceil(extract(epoch from s.locked_until - now()) / 60);
    return jsonb_build_object('ok', false, 'error', format('Too many wrong PINs. Try again in %s min.', mins));
  end if;
  if p_pin is null or p_pin !~ '^\d{4}$' or s.pin_hash <> extensions.crypt(p_pin, s.pin_hash) then
    update public.staff
       set failed_attempts = case when failed_attempts + 1 >= 5 then 0 else failed_attempts + 1 end,
           locked_until = case when failed_attempts + 1 >= 5 then now() + interval '5 minutes' else null end
     where id = s.id;
    return jsonb_build_object('ok', false, 'error',
      case when s.failed_attempts + 1 >= 5 then 'Too many wrong PINs. Locked for 5 minutes.'
           else format('Wrong PIN. %s tries left.', 5 - (s.failed_attempts + 1)) end);
  end if;
  update public.staff set failed_attempts = 0, locked_until = null where id = s.id;
  insert into public.staff_sessions (staff_id) values (s.id) returning token into t;
  return jsonb_build_object('ok', true, 'token', t, 'staff', public.pos_staff_json(s));
end $$;

create or replace function public.pos_sign_out(p_token uuid)
returns void language sql security definer set search_path = '' as $$
  delete from public.staff_sessions where token = p_token;
$$;

-- ---------- register ----------

-- Everything the register needs after sign in: who is signed in, store settings, the menu.
create or replace function public.pos_bootstrap(p_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare s public.staff; nxt bigint;
begin
  s := public.pos_auth(p_token);
  select last_value + case when is_called then 1 else 0 end into nxt from public.order_number_seq;
  return jsonb_build_object(
    'staff', public.pos_staff_json(s),
    'settings', public.pos_settings_json(),
    'next_number', nxt,
    'categories', (select coalesce(jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name) order by c.sort), '[]'::jsonb)
                     from public.categories c),
    'products', (select coalesce(jsonb_agg(jsonb_build_object(
                    'id', p.id, 'category_id', p.category_id, 'name', p.name, 'price', p.price, 'kind', p.kind,
                    'image_url', p.image_url, 'is_available', p.is_available, 'sort', p.sort)
                    order by p.sort, p.name), '[]'::jsonb)
                   from public.products p where not p.is_archived));
end $$;

-- Saves the order, its items (priced by the server, never the browser) and the payment in one
-- transaction, and puts the order on the barista queue as "new".
create or replace function public.pos_place_order(
  p_token uuid, p_type text, p_cup_name text, p_items jsonb,
  p_method text, p_received numeric default null, p_reference text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  s public.staff; o_id uuid; it jsonb; p public.products; q int;
  v_total numeric(10,2) := 0; v_received numeric(10,2); v_change numeric(10,2) := 0;
  v_ref text := nullif(trim(coalesce(p_reference, '')), '');
begin
  s := public.pos_auth(p_token);
  if p_type is null or p_type not in ('dine', 'take') then raise exception 'Choose Dine in or Take out.'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'The order has no items.';
  end if;
  if p_method is null or p_method not in ('cash', 'ewallet', 'card') then raise exception 'Choose a payment method.'; end if;

  insert into public.orders (type, cup_name, cashier_id)
  values (p_type, nullif(left(trim(coalesce(p_cup_name, '')), 30), ''), s.id)
  returning id into o_id;

  for it in select value from jsonb_array_elements(p_items) loop
    q := (it ->> 'qty')::int;
    if q is null or q < 1 or q > 99 then raise exception 'Invalid quantity.'; end if;
    select * into p from public.products where id = (it ->> 'id')::uuid and not is_archived;
    if not found then raise exception 'An item in this order is no longer on the menu. Remove it and try again.'; end if;
    if not p.is_available then raise exception '% is sold out. Remove it and try again.', p.name; end if;
    insert into public.order_items (order_id, product_id, name, qty, unit_price) values (o_id, p.id, p.name, q, p.price);
    v_total := v_total + p.price * q;
  end loop;

  if p_method = 'cash' then
    v_received := round(coalesce(p_received, 0), 2);
    if v_received < v_total then raise exception 'Cash received is less than the amount due.'; end if;
    v_change := v_received - v_total;
  elsif p_method = 'ewallet' then
    if v_ref is null or length(v_ref) < 6 then raise exception 'Enter the e-wallet reference number (at least 6 characters).'; end if;
    v_received := v_total;
  else
    v_received := v_total;
  end if;

  update public.orders set total = v_total, vat = round(v_total * 12 / 112, 2) where id = o_id;
  insert into public.payments (order_id, method, amount_due, amount_received, change, reference)
  values (o_id, p_method, v_total, v_received, v_change, left(v_ref, 40));
  return public.pos_receipt_json(o_id);
end $$;

create or replace function public.pos_receipt(p_token uuid, p_order uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.pos_auth(p_token);
  return public.pos_receipt_json(p_order);
end $$;

-- Any staff member can mark an item sold out / back in stock from the register.
create or replace function public.pos_set_available(p_token uuid, p_product uuid, p_available boolean)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.pos_auth(p_token);
  update public.products set is_available = p_available where id = p_product;
end $$;

-- ---------- barista queue ----------

create or replace function public.pos_queue(p_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.pos_auth(p_token);
  return jsonb_build_object(
    'now', now(),
    'orders', (select coalesce(jsonb_agg(jsonb_build_object(
        'id', o.id, 'number', o.number, 'type', o.type, 'cup_name', o.cup_name, 'status', o.status,
        'created_at', o.created_at, 'started_at', o.started_at, 'ready_at', o.ready_at,
        'items', (select jsonb_agg(jsonb_build_object('name', i.name, 'qty', i.qty) order by i.id)
                    from public.order_items i where i.order_id = o.id))
        order by o.created_at), '[]'::jsonb)
      from public.orders o where o.status in ('new', 'preparing', 'ready')));
end $$;

-- Moves an order one step: new → preparing → ready → served. If another device already moved it,
-- nothing happens (no error), so two baristas tapping at once is harmless.
create or replace function public.pos_advance_order(p_token uuid, p_order uuid, p_from text)
returns text language plpgsql security definer set search_path = '' as $$
declare nxt text; cur text;
begin
  perform public.pos_auth(p_token);
  nxt := case p_from when 'new' then 'preparing' when 'preparing' then 'ready' when 'ready' then 'served' end;
  if nxt is null then raise exception 'Invalid status.'; end if;
  update public.orders
     set status = nxt,
         started_at = case when nxt = 'preparing' then now() else started_at end,
         ready_at   = case when nxt = 'ready' then now() else ready_at end,
         served_at  = case when nxt = 'served' then now() else served_at end
   where id = p_order and status = p_from
  returning status into cur;
  if cur is null then select status into cur from public.orders where id = p_order; end if;
  return cur;
end $$;

-- ---------- sales ----------

create or replace function public.pos_sales(p_token uuid, p_range text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  tz constant text := 'Asia/Manila';
  days int := case p_range when 'today' then 1 when '7d' then 7 when '30d' then 30 end;
  today date := (now() at time zone tz)::date;
  cur_hour int := extract(hour from now() at time zone tz);
  v_from timestamptz; p_from timestamptz; p_to timestamptz;
  k jsonb; prev jsonb; buckets jsonb; top jsonb; mix jsonb; recent jsonb;
begin
  perform public.pos_auth(p_token);
  if days is null then raise exception 'Invalid range.'; end if;
  v_from := ((today - (days - 1))::timestamp) at time zone tz;
  p_from := v_from - days * interval '1 day';
  p_to := now() - days * interval '1 day';

  select jsonb_build_object('sales', coalesce(sum(total), 0), 'orders', count(*),
                            'avg', coalesce(round(avg(total), 2), 0))
    into k from public.orders where created_at >= v_from and status <> 'void';
  select jsonb_build_object('sales', coalesce(sum(total), 0), 'orders', count(*))
    into prev from public.orders where created_at >= p_from and created_at < p_to and status <> 'void';

  if days = 1 then
    select jsonb_agg(jsonb_build_object('hour', h, 'value', coalesce(v, 0), 'current', h = cur_hour) order by h)
      into buckets
      from generate_series(least(6, cur_hour), greatest(21, least(cur_hour, 23))) h
      left join (select extract(hour from created_at at time zone tz)::int hh, sum(total) v
                   from public.orders where created_at >= v_from and status <> 'void' group by 1) x on x.hh = h;
  else
    select jsonb_agg(jsonb_build_object('date', g.dd::date, 'value', coalesce(v, 0), 'current', g.dd::date = today) order by g.dd)
      into buckets
      from generate_series(today - (days - 1), today, interval '1 day') g(dd)
      left join (select (created_at at time zone tz)::date as dday, sum(total) as v
                   from public.orders where created_at >= v_from and status <> 'void' group by 1) x on x.dday = g.dd::date;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('name', name, 'units', units) order by units desc, name), '[]'::jsonb)
    into top
    from (select i.name, sum(i.qty) units from public.order_items i join public.orders o on o.id = i.order_id
           where o.created_at >= v_from and o.status <> 'void' group by i.name order by 2 desc, 1 limit 5) t;

  select coalesce(jsonb_agg(jsonb_build_object('method', method, 'amount', amount, 'pct', pct)
            order by amount desc), '[]'::jsonb)
    into mix
    from (select method, amount,
                 case when sum(amount) over () > 0 then round(amount * 100 / sum(amount) over ()) else 0 end pct
            from (select p.method, sum(o.total) amount from public.payments p join public.orders o on o.id = p.order_id
                   where o.created_at >= v_from and o.status <> 'void' group by p.method) m0) m;

  select coalesce(jsonb_agg(r order by (r ->> 'number')::int desc), '[]'::jsonb) into recent
    from (select jsonb_build_object('id', o.id, 'number', o.number, 'created_at', o.created_at, 'type', o.type,
                   'cup_name', o.cup_name, 'status', o.status, 'total', o.total, 'method', p.method,
                   'cashier', st.name,
                   'items', (select sum(qty) from public.order_items i where i.order_id = o.id)) r
            from public.orders o
            left join public.payments p on p.order_id = o.id
            left join public.staff st on st.id = o.cashier_id
           where o.created_at >= v_from
           order by o.number desc limit 30) z;

  return jsonb_build_object('range', p_range, 'now', now(), 'kpis', k, 'prev', prev, 'buckets', buckets,
                            'top', top, 'mix', mix, 'recent', recent,
                            'demo', (select value from public.app_settings where key = 'demo_data') = 'true');
end $$;

-- Full export of the selected range for the CSV download on the Sales screen.
create or replace function public.pos_sales_export(p_token uuid, p_range text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  tz constant text := 'Asia/Manila';
  days int := case p_range when 'today' then 1 when '7d' then 7 when '30d' then 30 end;
  v_from timestamptz;
begin
  perform public.pos_auth(p_token);
  if days is null then raise exception 'Invalid range.'; end if;
  v_from := (((now() at time zone tz)::date - (days - 1))::timestamp) at time zone tz;
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'number', o.number, 'created_at', to_char(o.created_at at time zone tz, 'YYYY-MM-DD HH24:MI'),
            'type', o.type, 'cup_name', o.cup_name, 'status', o.status, 'cashier', st.name,
            'items', (select string_agg(i.qty || 'x ' || i.name, '; ' order by i.id) from public.order_items i where i.order_id = o.id),
            'total', o.total, 'vat', o.vat, 'method', p.method, 'reference', p.reference) order by o.number), '[]'::jsonb)
          from public.orders o
          left join public.payments p on p.order_id = o.id
          left join public.staff st on st.id = o.cashier_id
          where o.created_at >= v_from);
end $$;

-- Void a paid order (manager only). It stays in history marked void and leaves the sales totals.
create or replace function public.pos_void_order(p_token uuid, p_order uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.pos_auth(p_token, array['manager']);
  update public.orders set status = 'void' where id = p_order;
end $$;

-- ---------- manage: menu ----------

create or replace function public.pos_save_product(p_token uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r public.products; v_id uuid := nullif(p ->> 'id', '')::uuid;
begin
  perform public.pos_auth(p_token, array['manager']);
  if not exists (select 1 from public.categories where id = p ->> 'category_id') then raise exception 'Choose a category.'; end if;
  if coalesce((p ->> 'price')::numeric, 0) <= 0 then raise exception 'Enter a price above zero.'; end if;
  if length(trim(coalesce(p ->> 'name', ''))) = 0 then raise exception 'Enter a name.'; end if;
  if v_id is null then
    insert into public.products (category_id, name, price, kind, image_url, is_available, sort)
    values (p ->> 'category_id', trim(p ->> 'name'), round((p ->> 'price')::numeric, 2), p ->> 'kind',
            nullif(p ->> 'image_url', ''), coalesce((p ->> 'is_available')::boolean, true),
            coalesce((select max(sort) + 1 from public.products where category_id = p ->> 'category_id'), 0))
    returning * into r;
  else
    update public.products
       set category_id = p ->> 'category_id', name = trim(p ->> 'name'), price = round((p ->> 'price')::numeric, 2),
           kind = p ->> 'kind', image_url = nullif(p ->> 'image_url', ''),
           is_available = coalesce((p ->> 'is_available')::boolean, is_available)
     where id = v_id and not is_archived
    returning * into r;
    if not found then raise exception 'That item no longer exists.'; end if;
  end if;
  return to_jsonb(r);
end $$;

-- Items are archived, not deleted, so past orders and receipts keep their history.
create or replace function public.pos_delete_product(p_token uuid, p_product uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform public.pos_auth(p_token, array['manager']);
  update public.products set is_archived = true, is_available = false where id = p_product;
end $$;

-- ---------- manage: staff ----------

create or replace function public.pos_staff_admin(p_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform public.pos_auth(p_token, array['manager']);
  return (select coalesce(jsonb_agg(jsonb_build_object(
            'id', s.id, 'name', s.name, 'initials', s.initials, 'color', s.color, 'role', s.role,
            'is_active', s.is_active, 'locked', s.locked_until is not null and s.locked_until > now())
            order by s.is_active desc, s.sort, s.name), '[]'::jsonb) from public.staff s);
end $$;

create or replace function public.pos_save_staff(p_token uuid, p jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare me public.staff; v_id uuid := nullif(p ->> 'id', '')::uuid; v_pin text := nullif(p ->> 'pin', '');
        v_role text := p ->> 'role'; v_active boolean := coalesce((p ->> 'is_active')::boolean, true);
begin
  me := public.pos_auth(p_token, array['manager']);
  if length(trim(coalesce(p ->> 'name', ''))) = 0 then raise exception 'Enter a name.'; end if;
  if v_role not in ('cashier', 'barista', 'manager') then raise exception 'Choose a role.'; end if;
  if v_pin is not null and v_pin !~ '^\d{4}$' then raise exception 'The PIN must be exactly 4 digits.'; end if;
  if v_id is null then
    if v_pin is null then raise exception 'Set a 4-digit PIN for the new staff member.'; end if;
    insert into public.staff (name, initials, color, role, pin_hash, sort)
    values (trim(p ->> 'name'), upper(left(coalesce(nullif(trim(p ->> 'initials'), ''), left(trim(p ->> 'name'), 2)), 3)),
            coalesce(nullif(p ->> 'color', ''), '#A8501C'), v_role, extensions.crypt(v_pin, extensions.gen_salt('bf')),
            coalesce((select max(sort) + 1 from public.staff), 0));
  else
    if v_id = me.id and (v_role <> 'manager' or not v_active) then
      raise exception 'You cannot remove your own manager access.';
    end if;
    update public.staff
       set name = trim(p ->> 'name'),
           initials = upper(left(coalesce(nullif(trim(p ->> 'initials'), ''), left(trim(p ->> 'name'), 2)), 3)),
           color = coalesce(nullif(p ->> 'color', ''), color), role = v_role, is_active = v_active,
           pin_hash = case when v_pin is null then pin_hash else extensions.crypt(v_pin, extensions.gen_salt('bf')) end,
           failed_attempts = case when v_pin is null then failed_attempts else 0 end,
           locked_until = case when v_pin is null then locked_until else null end
     where id = v_id;
    if not v_active then delete from public.staff_sessions where staff_id = v_id; end if;
  end if;
  if not exists (select 1 from public.staff where role = 'manager' and is_active) then
    raise exception 'Keep at least one active manager.';
  end if;
end $$;

-- ---------- manage: store settings ----------

create or replace function public.pos_save_settings(p_token uuid, p jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare k text;
begin
  perform public.pos_auth(p_token, array['manager']);
  foreach k in array array['shop_name', 'shop_address', 'shop_tin', 'receipt_footer', 'ewallet_name'] loop
    if p ? k then
      insert into public.app_settings (key, value) values (k, left(coalesce(p ->> k, ''), 200))
      on conflict (key) do update set value = excluded.value;
    end if;
  end loop;
  return public.pos_settings_json();
end $$;

-- ---------- permissions ----------

revoke execute on all functions in schema public from public, anon, authenticated;

grant execute on function
  public.pos_staff_list(), public.pos_sign_in(uuid, text), public.pos_sign_out(uuid),
  public.pos_bootstrap(uuid), public.pos_place_order(uuid, text, text, jsonb, text, numeric, text),
  public.pos_receipt(uuid, uuid), public.pos_set_available(uuid, uuid, boolean),
  public.pos_queue(uuid), public.pos_advance_order(uuid, uuid, text),
  public.pos_sales(uuid, text), public.pos_sales_export(uuid, text), public.pos_void_order(uuid, uuid),
  public.pos_save_product(uuid, jsonb), public.pos_delete_product(uuid, uuid),
  public.pos_staff_admin(uuid), public.pos_save_staff(uuid, jsonb), public.pos_save_settings(uuid, jsonb)
to anon, authenticated;

-- The photo-upload Edge Function checks the manager's session with the service role.
grant execute on function public.pos_auth(uuid, text[]) to service_role;
