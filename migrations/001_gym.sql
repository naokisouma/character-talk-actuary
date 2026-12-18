create table if not exists sessions (
  owner text not null,
  id text not null,
  data jsonb not null default '{}'::jsonb,
  primary key (owner, id)
);

create table if not exists scenarios (
  owner text not null,
  session_id text not null,
  scenario jsonb not null,
  primary key (owner, session_id)
);

create table if not exists reviews (
  owner text not null,
  session_id text not null,
  review jsonb not null,
  primary key (owner, session_id)
);

create table if not exists metrics (
  id bigserial primary key,
  owner text not null,
  row jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists metrics_owner_id_idx on metrics (owner, id);

create table if not exists weaknesses (
  owner text not null,
  id text not null,
  pattern text not null,
  said text not null default '',
  target text not null,
  seen integer not null default 1,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  used_in jsonb not null default '[]'::jsonb,
  session_id text,
  primary key (owner, id)
);
