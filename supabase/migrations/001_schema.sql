-- Tasa Coffee POS — schema.
-- Security model: the browser only holds the publishable (anon) key. Every table has RLS on with
-- NO policies, so nothing can be read or written directly. The app calls the pos_* functions
-- below (SECURITY DEFINER). Staff sign in with a 4-digit PIN (bcrypt-hashed) and get a session
-- token that every other function checks. 5 wrong PINs lock that staff member for 5 minutes.

create extension if not exists pgcrypto with schema extensions;

create table public.app_settings (
  key text primary key,
  value text not null default ''
);

create table public.staff (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(trim(name)) between 1 and 40),
  initials text not null check (length(initials) between 1 and 3),
  color text not null default '#A8501C',
  role text not null check (role in ('cashier', 'barista', 'manager')),
  pin_hash text not null,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  is_active boolean not null default true,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

create table public.staff_sessions (
  token uuid primary key default gen_random_uuid(),
  staff_id uuid not null references public.staff(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '14 hours'
);
create index on public.staff_sessions (staff_id);

create table public.categories (
  id text primary key,
  name text not null,
  sort int not null default 0
);

create table public.products (
  id uuid primary key default gen_random_uuid(),
  category_id text not null references public.categories(id),
  name text not null check (length(trim(name)) between 1 and 60),
  price numeric(10,2) not null check (price > 0 and price < 100000),
  kind text not null check (kind in ('hot', 'iced', 'pastry')),
  image_url text,
  is_available boolean not null default true,
  is_archived boolean not null default false,
  sort int not null default 0,
  created_at timestamptz not null default now()
);
create index on public.products (category_id, sort);

create sequence public.order_number_seq start 1001;

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  number int not null unique default nextval('public.order_number_seq'),
  type text not null check (type in ('dine', 'take')),
  cup_name text,
  status text not null default 'new' check (status in ('new', 'preparing', 'ready', 'served', 'void')),
  total numeric(10,2) not null default 0,
  vat numeric(10,2) not null default 0,
  cashier_id uuid references public.staff(id),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  ready_at timestamptz,
  served_at timestamptz
);
create index on public.orders (created_at);
create index on public.orders (status) where status in ('new', 'preparing', 'ready');

-- Name and unit price are copied at the time of sale so old receipts never change.
create table public.order_items (
  id bigint generated always as identity primary key,
  order_id uuid not null references public.orders(id) on delete cascade,
  product_id uuid references public.products(id),
  name text not null,
  qty int not null check (qty between 1 and 999),
  unit_price numeric(10,2) not null
);
create index on public.order_items (order_id);
create index on public.order_items (product_id);

create table public.payments (
  id bigint generated always as identity primary key,
  order_id uuid not null unique references public.orders(id) on delete cascade,
  method text not null check (method in ('cash', 'ewallet', 'card')),
  amount_due numeric(10,2) not null,
  amount_received numeric(10,2) not null,
  change numeric(10,2) not null default 0,
  reference text,
  paid_at timestamptz not null default now()
);

alter table public.app_settings enable row level security;
alter table public.staff enable row level security;
alter table public.staff_sessions enable row level security;
alter table public.categories enable row level security;
alter table public.products enable row level security;
alter table public.orders enable row level security;
alter table public.order_items enable row level security;
alter table public.payments enable row level security;

revoke all on all tables in schema public from anon, authenticated;
revoke all on sequence public.order_number_seq from anon, authenticated;
