create table if not exists users (
  id serial primary key,
  email text unique,
  password_hash text,
  token_hash text unique,
  diet text not null check (diet in ('veg','jain','eggetarian','nonveg')),
  allergens text[] not null default '{}',
  city text not null,
  address text,
  lat double precision,
  lng double precision,
  budget int not null default 500
);
create table if not exists restaurants (
  id text primary key,
  name text not null,
  city text not null,
  cuisine text not null,
  description text,               -- untrusted text: never send to the LLM
  lat double precision not null,
  lng double precision not null,
  rating real not null,
  open_hours text not null,
  is_open boolean not null,
  price_band int not null
);
create table if not exists dishes (
  id text primary key,
  restaurant_id text not null references restaurants(id),
  name text not null,
  veg_type text not null check (veg_type in ('veg','egg','nonveg')),
  jain_friendly boolean not null,
  spice_level int not null,
  allergens text[] not null,
  price int not null,
  prep_minutes int not null,
  rating real not null
);
create index if not exists dishes_restaurant on dishes(restaurant_id);
create table if not exists cart_items (
  user_id int not null references users(id) on delete cascade,
  dish_id text not null references dishes(id),
  qty int not null check (qty between 1 and 50),
  primary key (user_id, dish_id)
);
create table if not exists confirmations (
  id uuid primary key,
  user_id int not null references users(id) on delete cascade,
  cart_hash text not null,
  total int not null,
  expires_at timestamptz not null,
  used_at timestamptz
);
create table if not exists orders (
  id serial primary key,
  user_id int not null references users(id) on delete cascade,
  restaurant_id text not null references restaurants(id),
  items jsonb not null,
  total int not null,
  address text,
  eta_minutes int not null,
  placed_at timestamptz not null default now(),
  cancelled_at timestamptz
);
