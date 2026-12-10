-- Tasa Coffee POS — starting data: store settings, staff, menu, and a generator for sample sales.
-- Staff PINs (change them in Manage → Staff before going live):
--   Mika R. (cashier) 1234 · Joel S. (barista) 5678 · Ana P. (manager) 2468

insert into public.app_settings (key, value) values
  ('shop_name', 'Tasa Coffee'),
  ('shop_address', '88 Maginhawa St., Teachers Village, Quezon City'),
  ('shop_tin', '000-000-000-000'),
  ('receipt_footer', 'Thank you, see you again! Salamat po.'),
  ('ewallet_name', 'GCash / Maya'),
  ('demo_data', 'true');

insert into public.staff (name, initials, color, role, pin_hash, sort) values
  ('Mika R.', 'MR', '#A8501C', 'cashier', extensions.crypt('1234', extensions.gen_salt('bf')), 0),
  ('Joel S.', 'JS', '#2F6B4F', 'barista', extensions.crypt('5678', extensions.gen_salt('bf')), 1),
  ('Ana P.',  'AP', '#5A3920', 'manager', extensions.crypt('2468', extensions.gen_salt('bf')), 2);

insert into public.categories (id, name, sort) values
  ('hot', 'Hot coffee', 0), ('iced', 'Iced coffee', 1), ('non', 'Non-coffee', 2), ('pastry', 'Pastries', 3);

insert into public.products (category_id, kind, name, price, image_url, sort) values
  ('hot', 'hot', 'Espresso', 90, 'img/menu/espresso.jpg', 0),
  ('hot', 'hot', 'Americano', 110, 'img/menu/americano.jpg', 1),
  ('hot', 'hot', 'Cappuccino', 130, 'img/menu/cappuccino.jpg', 2),
  ('hot', 'hot', 'Café Latte', 140, 'img/menu/cafe-latte.jpg', 3),
  ('hot', 'hot', 'Flat White', 140, 'img/menu/flat-white.jpg', 4),
  ('hot', 'hot', 'Spanish Latte', 150, 'img/menu/spanish-latte.jpg', 5),
  ('hot', 'hot', 'Mocha', 150, 'img/menu/mocha.jpg', 6),
  ('hot', 'hot', 'Caramel Macchiato', 160, 'img/menu/caramel-macchiato.jpg', 7),
  ('iced', 'iced', 'Iced Americano', 120, 'img/menu/iced-americano.jpg', 0),
  ('iced', 'iced', 'Iced Latte', 150, 'img/menu/iced-latte.jpg', 1),
  ('iced', 'iced', 'Iced Spanish Latte', 160, 'img/menu/iced-spanish-latte.jpg', 2),
  ('iced', 'iced', 'Cold Brew', 140, 'img/menu/cold-brew.jpg', 3),
  ('iced', 'iced', 'Iced Mocha', 160, 'img/menu/iced-mocha.jpg', 4),
  ('iced', 'iced', 'Iced Caramel Macchiato', 170, 'img/menu/iced-caramel-macchiato.jpg', 5),
  ('iced', 'iced', 'Coffee Tonic', 150, 'img/menu/coffee-tonic.jpg', 6),
  ('iced', 'iced', 'Dirty Matcha', 180, 'img/menu/dirty-matcha.jpg', 7),
  ('non', 'hot', 'Matcha Latte', 160, 'img/menu/matcha-latte.jpg', 0),
  ('non', 'hot', 'Hot Chocolate', 130, 'img/menu/hot-chocolate.jpg', 1),
  ('non', 'hot', 'Chai Latte', 140, 'img/menu/chai-latte.jpg', 2),
  ('non', 'iced', 'Iced Matcha', 170, 'img/menu/iced-matcha.jpg', 3),
  ('non', 'iced', 'Strawberry Milk', 150, 'img/menu/strawberry-milk.jpg', 4),
  ('non', 'iced', 'Lemon Iced Tea', 110, 'img/menu/lemon-iced-tea.jpg', 5),
  ('non', 'hot', 'Hot Tea', 90, 'img/menu/hot-tea.jpg', 6),
  ('non', 'iced', 'Calamansi Soda', 100, 'img/menu/calamansi-soda.jpg', 7),
  ('pastry', 'pastry', 'Croissant', 95, 'img/menu/croissant.jpg', 0),
  ('pastry', 'pastry', 'Ensaymada', 70, 'img/menu/ensaymada.jpg', 1),
  ('pastry', 'pastry', 'Banana Bread', 85, 'img/menu/banana-bread.jpg', 2),
  ('pastry', 'pastry', 'Choc Chip Cookie', 75, 'img/menu/choc-chip-cookie.jpg', 3),
  ('pastry', 'pastry', 'Cheesecake Slice', 140, 'img/menu/cheesecake.jpg', 4),
  ('pastry', 'pastry', 'Cinnamon Roll', 110, 'img/menu/cinnamon-roll.jpg', 5),
  ('pastry', 'pastry', 'Blueberry Muffin', 90, 'img/menu/blueberry-muffin.jpg', 6),
  ('pastry', 'pastry', 'Ham & Cheese Toastie', 130, 'img/menu/ham-cheese-toastie.jpg', 7);

-- One sample order with 1–4 items (popular items picked more often) and a payment.
create or replace function public.pos_seed_one(p_ts timestamptz, p_status text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  names text[] := array['Ana','Ben','Cris','Dani','Ella','Gio','Hana','Ivan','Jo','Kat','Leo','Mae','Nico','Pia','Rey',
                        'Sam','Tin','Vic','Yna','Zoe','Bea','Carlo','Iya','Migs','Pat','Rica','Toni','Wen'];
  o_id uuid; tot numeric(10,2); meth text; rec numeric(10,2); r float := random(); k int;
  cashier uuid;
begin
  select id into cashier from public.staff where role in ('cashier', 'manager') and is_active order by random() limit 1;
  k := case when r < 0.45 then 1 when r < 0.86 then 2 when r < 0.97 then 3 else 4 end;
  insert into public.orders (type, cup_name, status, cashier_id, created_at, started_at, ready_at, served_at)
  values (case when random() < 0.55 then 'dine' else 'take' end,
          case when random() < 0.85 then names[1 + floor(random() * array_length(names, 1))::int] end,
          p_status, cashier, p_ts,
          case when p_status in ('preparing', 'ready', 'served') then p_ts + interval '40 seconds' end,
          case when p_status in ('ready', 'served') then p_ts + interval '3 minutes' + random() * interval '4 minutes' end,
          case when p_status = 'served' then p_ts + interval '8 minutes' + random() * interval '4 minutes' end)
  returning id into o_id;

  insert into public.order_items (order_id, product_id, name, qty, unit_price)
  select o_id, p.id, p.name, case when random() < 0.84 then 1 when random() < 0.8 then 2 else 3 end, p.price
    from public.products p
   where not p.is_archived and p.is_available
   order by -ln(1 - random()) / (case p.name
      when 'Spanish Latte' then 7 when 'Iced Spanish Latte' then 6 when 'Iced Americano' then 6
      when 'Café Latte' then 4.5 when 'Croissant' then 4.5 when 'Cold Brew' then 4 when 'Iced Latte' then 4
      when 'Matcha Latte' then 3 when 'Ensaymada' then 3.5 when 'Americano' then 3 when 'Dirty Matcha' then 2.5
      when 'Cappuccino' then 2.5 when 'Banana Bread' then 2.5 else 1.2 end)
   limit k;

  select sum(qty * unit_price) into tot from public.order_items where order_id = o_id;
  update public.orders set total = tot, vat = round(tot * 12 / 112, 2) where id = o_id;

  r := random();
  meth := case when r < 0.45 then 'ewallet' when r < 0.85 then 'cash' else 'card' end;
  r := random();
  rec := case when meth <> 'cash' or r < 0.2 then tot
              when r < 0.55 then ceil(tot / 100) * 100
              when r < 0.85 then ceil(tot / 500) * 500
              else ceil(tot / 1000) * 1000 end;
  insert into public.payments (order_id, method, amount_due, amount_received, change, reference, paid_at)
  values (o_id, meth, tot, rec, rec - tot,
          case meth when 'ewallet' then lpad((floor(random() * 1e13))::bigint::text, 13, '0')
                    when 'card' then lpad((floor(random() * 1e6))::int::text, 6, '0') end,
          p_ts);
end $$;

-- Sample sales for the last p_days days (shop hours 6 AM–9 PM, Manila time), plus a few open
-- orders on the barista queue if the shop is open right now.
create or replace function public.pos_seed_history(p_days int default 30)
returns int language plpgsql security definer set search_path = '' as $$
declare
  tz constant text := 'Asia/Manila';
  today date := (now() at time zone tz)::date;
  cur_hour int := extract(hour from now() at time zone tz);
  -- orders per hour, index = hour + 1
  w int[] := array[0,0,0,0,0,0, 3,8,11,9,6,5, 8,7,5,5,7,6, 5,4,3,2,0,0];
  d date; h int; n int; ts timestamptz; cnt int := 0;
begin
  for d in select generate_series(today - (p_days - 1), today, interval '1 day')::date loop
    for h in 6..21 loop
      n := floor(w[h + 1] * (case when extract(isodow from d) in (6, 7) then 1.25 else 1 end) * (0.65 + random() * 0.7))::int;
      for ts in select ((d + make_time(h, floor(random() * 60)::int, floor(random() * 59)::int)::interval) at time zone tz) t
                  from generate_series(1, n) order by 1 loop
        exit when ts > now() - interval '15 minutes';
        perform public.pos_seed_one(ts, 'served');
        cnt := cnt + 1;
      end loop;
    end loop;
  end loop;

  if cur_hour between 6 and 21 then
    perform public.pos_seed_one(now() - interval '13 minutes', 'ready');
    perform public.pos_seed_one(now() - interval '11 minutes', 'ready');
    perform public.pos_seed_one(now() - interval '8 minutes', 'preparing');
    perform public.pos_seed_one(now() - interval '4 minutes', 'preparing');
    perform public.pos_seed_one(now() - interval '3 minutes', 'new');
    perform public.pos_seed_one(now() - interval '1 minute', 'new');
    cnt := cnt + 6;
  end if;
  return cnt;
end $$;

-- Manage → Store: replace all orders with fresh sample data, or wipe them to go live.
create or replace function public.pos_reset_sales(p_token uuid, p_with_sample boolean)
returns int language plpgsql security definer set search_path = '' as $$
declare n int := 0;
begin
  perform public.pos_auth(p_token, array['manager']);
  delete from public.orders where true;
  perform setval('public.order_number_seq', 1001, false);
  if p_with_sample then
    n := public.pos_seed_history(30);
  end if;
  insert into public.app_settings (key, value) values ('demo_data', p_with_sample::text)
  on conflict (key) do update set value = excluded.value;
  return n;
end $$;

revoke execute on function public.pos_seed_one(timestamptz, text), public.pos_seed_history(int)
  from public, anon, authenticated;
revoke execute on function public.pos_reset_sales(uuid, boolean) from public;
grant execute on function public.pos_reset_sales(uuid, boolean) to anon, authenticated;

select public.pos_seed_history(30);
