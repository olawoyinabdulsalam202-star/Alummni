begin;

do $$
declare
  duplicates text;
  invalid_values text;
  constraint_row record;
  status_constraint text;
begin
  if to_regclass('public.categories') is not null then
    select string_agg(format('%s (%s)', names.name, names.count), ', ')
    into duplicates
    from (
      select lower(name) as name, count(*) as count
      from public.categories
      group by lower(name)
      having count(*) > 1
    ) as names;

    if duplicates is not null then
      raise exception 'Duplicate category names: %', duplicates;
    end if;
  end if;

  if to_regclass('public.budget_items') is not null then
    if exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'budget_items'
        and column_name = 'cost'
    ) and not exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'budget_items'
        and column_name = 'unit_cost'
    ) then
      raise exception 'budget_items.cost may contain line totals; confirm its meaning before migrating';
    end if;
  end if;

  if to_regclass('public.project_shares') is not null then
    select string_agg(distinct coalesce(channel, '<null>'), ', ')
    into invalid_values
    from public.project_shares
    where channel not in ('whatsapp', 'instagram', 'facebook', 'x', 'copy_link')
       or channel is null;

    if invalid_values is not null then
      raise exception 'Unexpected project_shares.channel values: %', invalid_values;
    end if;
  end if;

  if to_regclass('public.graduation_sets') is not null then
    select string_agg(format('%s (%s)', duplicates.school_id, duplicates.year), ', ')
    into duplicates
    from (
      select school_id, year
      from public.graduation_sets
      where year is not null
      group by school_id, year
      having count(*) > 1
    ) as duplicates;

    if duplicates is not null then
      raise exception 'Duplicate graduation set years: %', duplicates;
    end if;
  end if;

  if to_regclass('public.school_change_requests') is not null then
    select string_agg(format('%s (%s)', duplicates.school_id, duplicates.count), ', ')
    into duplicates
    from (
      select school_id, count(*) as count
      from public.school_change_requests
      where status = 'pending'
      group by school_id
      having count(*) > 1
    ) as duplicates;

    if duplicates is not null then
      raise exception 'Multiple pending school change requests: %', duplicates;
    end if;

    select conname into constraint_row
    from pg_constraint
    where conrelid = 'public.school_change_requests'::regclass
      and conname = 'school_change_requests_status_check'
      and contype = 'c';

    if found then
      select pg_get_constraintdef(oid)
      into status_constraint
      from pg_constraint
      where conrelid = 'public.school_change_requests'::regclass
        and conname = constraint_row.conname;
    end if;

    if found and (
      status_constraint not ilike '%pending%'
      or status_constraint not ilike '%approved%'
      or status_constraint not ilike '%declined%'
      or status_constraint not ilike '%withdrawn%'
    ) then
      execute format(
        'alter table public.school_change_requests drop constraint %I',
        constraint_row.conname
      );
    end if;

    if not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.school_change_requests'::regclass
        and conname = 'school_change_requests_status_check'
    ) then
      alter table public.school_change_requests
        add constraint school_change_requests_status_check
        check (status in ('pending', 'approved', 'declined', 'withdrawn', 'rejected'))
        not valid;
    end if;
  end if;
end
$$;

alter table if exists public.projects
  add column if not exists headline text,
  add column if not exists priority text,
  add column if not exists story_title text,
  add column if not exists tagline text,
  add column if not exists impact jsonb,
  add column if not exists budget_reviewed_at timestamptz,
  add column if not exists budget_document_path text,
  add column if not exists budget_document_size bigint;

do $$
begin
  if to_regclass('public.projects') is not null
    and not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.projects'::regclass
        and conname = 'projects_priority_check'
    )
  then
    alter table public.projects
      add constraint projects_priority_check
      check (priority in ('urgent', 'high_impact'))
      not valid;
  end if;
end
$$;

create unique index if not exists categories_name_lower_uidx
  on public.categories (lower(name));

alter table if exists public.schools
  add column if not exists pupil_count integer,
  add column if not exists kind text,
  add column if not exists first_set_year integer,
  add column if not exists last_set_year integer;

do $$
begin
  if to_regclass('public.schools') is not null
    and not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.schools'::regclass
        and conname = 'schools_graduation_year_range_check'
    )
  then
    execute format(
      'alter table public.schools add constraint schools_graduation_year_range_check check ((first_set_year is null and last_set_year is null) or (first_set_year is not null and last_set_year is not null and first_set_year <= last_set_year and first_set_year between 1950 and %s and last_set_year between 1950 and %s)) not valid',
      extract(year from current_date)::integer,
      extract(year from current_date)::integer
    );
  end if;
end
$$;

create unique index if not exists graduation_sets_school_year_uidx
  on public.graduation_sets (school_id, year);

alter table if exists public.project_updates
  add column if not exists author_id uuid references public.profiles (id);

alter table if exists public.contributions
  alter column phone drop not null,
  alter column full_name drop not null;

do $$
begin
  if to_regclass('public.contributions') is not null
    and not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.contributions'::regclass
        and conname = 'contributions_public_full_name_check'
    )
  then
    alter table public.contributions
      add constraint contributions_public_full_name_check
      check (visibility <> 'public' or full_name is not null)
      not valid;
  end if;
end
$$;

alter table if exists public.school_change_requests
  add column if not exists changes jsonb,
  add column if not exists reason text,
  add column if not exists resolved_at timestamptz,
  add column if not exists resolved_by uuid references public.profiles (id);

do $$
begin
  if to_regclass('public.school_change_requests') is not null then
    if exists (
      select 1
      from information_schema.columns
      where table_schema = 'public'
        and table_name = 'school_change_requests'
        and column_name = 'new_value'
    ) then
      execute $copy$
        update public.school_change_requests
        set changes = jsonb_build_array(
          jsonb_build_object('field', field, 'from', null, 'to', new_value)
        )
        where changes is null
      $copy$;
    end if;

    if not exists (
      select 1
      from pg_constraint
      where conrelid = 'public.school_change_requests'::regclass
        and conname = 'school_change_requests_status_check'
    ) then
      alter table public.school_change_requests
        add constraint school_change_requests_status_check
        check (status in ('pending', 'approved', 'declined', 'withdrawn', 'rejected'))
        not valid;
    end if;
  end if;
end
$$;

create unique index if not exists school_change_requests_one_pending_uidx
  on public.school_change_requests (school_id)
  where status = 'pending';

do $$
begin
  if to_regclass('public.project_shares') is null then
    create table public.project_shares (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references public.projects (id) on delete cascade,
      channel text not null check (channel in ('whatsapp', 'instagram', 'facebook', 'x', 'copy_link')),
      created_at timestamptz not null default now()
    );
    alter table public.project_shares enable row level security;
  elsif not exists (
    select 1
    from pg_constraint
    where conrelid = 'public.project_shares'::regclass
      and conname = 'project_shares_channel_check'
  ) then
    alter table public.project_shares
      add constraint project_shares_channel_check
      check (channel in ('whatsapp', 'instagram', 'facebook', 'x', 'copy_link'))
      not valid;
  end if;
end
$$;

alter table if exists public.project_shares enable row level security;

commit;
