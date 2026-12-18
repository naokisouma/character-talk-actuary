create table if not exists usage_budget (
  owner text not null,
  action text not null,
  window_start timestamptz not null,
  n integer not null default 0,
  chars integer not null default 0,
  primary key (owner, action, window_start)
);
