create table if not exists usage_hits (
  owner text not null,
  action text not null,
  chars integer not null default 0,
  at timestamptz not null default now()
);

create index if not exists usage_hits_lookup_idx on usage_hits (owner, action, at);

create table if not exists app_kv (
  id text primary key,
  value text not null
);
