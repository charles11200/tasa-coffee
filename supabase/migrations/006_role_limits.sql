-- Role limits:
--   Admin (manager): everything.
--   Cashier: take orders and payments, print receipts, run the queue, mark items sold out. No Sales.
--   Barista: run the queue and mark items sold out only. No orders, payments, receipts or Sales.
-- The checks live here, so hiding a screen in the browser is not what keeps people out.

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
    if p_roles = array['manager'] then
      raise exception 'Only an admin can do this.';
    end if;
    raise exception 'Your role can''t do this. Ask a cashier or an admin.';
  end if;
  return s;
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
  s := public.pos_auth(p_token, array['cashier', 'manager']);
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
  perform public.pos_auth(p_token, array['cashier', 'manager']);
  return public.pos_receipt_json(p_order);
end $$;

-- Sales and the CSV export are for the admin only.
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
  perform public.pos_auth(p_token, array['manager']);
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
  perform public.pos_auth(p_token, array['manager']);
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
