create extension if not exists pgcrypto;

create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  role text not null check (role in ('school', 'admin')),
  full_name text not null,
  username text not null unique check (username = lower(username)),
  email text not null,
  phone text unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.schools (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null unique references public.profiles (id) on delete cascade,
  name text not null,
  school_type text not null check (school_type in ('private', 'public')),
  registration_number text not null unique,
  address text not null,
  city text,
  contact_name text not null,
  contact_role text not null,
  contact_email text not null,
  contact_phone text,
  logo_url text,
  status text not null default 'pending' check (status in ('pending', 'approved', 'changes_requested', 'declined')),
  reviewer_note text,
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.school_documents (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  doc_type text not null,
  storage_path text not null unique,
  file_name text not null,
  size_bytes bigint not null check (size_bytes >= 0),
  is_valid boolean not null default false,
  created_at timestamptz not null default now()
);

create table public.school_change_requests (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  field text not null,
  new_value text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'rejected')),
  admin_note text,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create table public.graduation_sets (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  label text not null,
  year integer,
  created_at timestamptz not null default now(),
  unique (school_id, label)
);

create table public.categories (
  id uuid primary key default gen_random_uuid(),
  name text not null unique,
  created_at timestamptz not null default now()
);

create table public.projects (
  id uuid primary key default gen_random_uuid(),
  school_id uuid not null references public.schools (id) on delete cascade,
  slug text not null unique,
  title text not null,
  category_id uuid not null references public.categories (id),
  pitch text not null,
  target_amount bigint not null check (target_amount > 0),
  target_completion_date date,
  status text not null default 'draft' check (status in ('draft', 'pending_review', 'changes_requested', 'active', 'completed', 'declined')),
  submitted_at timestamptz,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.project_media (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  storage_path text not null unique,
  type text not null check (type in ('image', 'video')),
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);

create table public.budget_items (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  item text not null,
  quantity numeric not null check (quantity > 0),
  unit_cost bigint not null check (unit_cost >= 0),
  created_at timestamptz not null default now()
);

create table public.project_reviews (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null unique references public.projects (id) on delete cascade,
  checks jsonb not null default '{}'::jsonb,
  note text,
  reviewer_id uuid references public.profiles (id),
  decision text check (decision in ('approved', 'changes_requested', 'declined')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.project_updates (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references public.projects (id) on delete cascade,
  quick_status text not null check (quick_status in ('foundation_laid', 'work_started', 'equipment_delivered', 'completed')),
  note text not null,
  notify_donors boolean not null default false,
  published_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

create table public.project_update_media (
  id uuid primary key default gen_random_uuid(),
  update_id uuid not null references public.project_updates (id) on delete cascade,
  storage_path text not null unique,
  type text not null check (type in ('image', 'video')),
  created_at timestamptz not null default now()
);

create table public.contributions (
  id uuid primary key default gen_random_uuid(),
  reference text not null unique,
  reply_token text not null unique,
  project_id uuid not null references public.projects (id),
  amount bigint not null check (amount > 0),
  visibility text not null check (visibility in ('public', 'anonymous')),
  full_name text,
  graduation_set_id uuid references public.graduation_sets (id),
  receipt_email text not null,
  phone text,
  dedication text,
  allow_contact boolean not null default false,
  status text not null default 'pledged' check (status in ('pledged', 'received', 'cancelled')),
  receipt_sent_at timestamptz,
  received_at timestamptz,
  cancel_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.pledge_messages (
  id uuid primary key default gen_random_uuid(),
  contribution_id uuid not null references public.contributions (id) on delete cascade,
  sender text not null check (sender in ('system', 'school', 'donor')),
  subject text,
  body text not null,
  email_message_id text,
  delivery_status text check (delivery_status in ('queued', 'sent', 'delivered', 'bounced', 'opened', 'failed')),
  read_by_school_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.email_log (
  id uuid primary key default gen_random_uuid(),
  contribution_id uuid not null references public.contributions (id) on delete cascade,
  to_address text not null,
  template text not null check (template in ('receipt_school', 'receipt_donor', 'school_message')),
  provider_id text,
  status text not null check (status in ('queued', 'sent', 'delivered', 'bounced', 'opened', 'failed')),
  sent_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.admin_notes (
  id uuid primary key default gen_random_uuid(),
  subject_type text not null check (subject_type in ('school', 'donor')),
  subject_id uuid not null,
  kind text not null check (kind in ('follow_up', 'satisfaction', 'call', 'email', 'site_visit')),
  body text not null,
  follow_up_date date,
  is_done boolean not null default false,
  author_id uuid not null references public.profiles (id),
  created_at timestamptz not null default now()
);

create table public.audit_log (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null references public.profiles (id),
  action text not null,
  target_type text not null,
  target_id uuid not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index schools_owner_id_idx on public.schools (owner_id);
create index school_documents_school_id_idx on public.school_documents (school_id);
create index projects_school_status_idx on public.projects (school_id, status);
create index projects_category_id_idx on public.projects (category_id);
create index contributions_project_status_idx on public.contributions (project_id, status);
create index contributions_created_at_idx on public.contributions (created_at desc);
create index pledge_messages_contribution_created_idx on public.pledge_messages (contribution_id, created_at);
create index admin_notes_follow_up_idx on public.admin_notes (follow_up_date) where is_done = false;
create index audit_log_target_created_idx on public.audit_log (target_type, target_id, created_at desc);

create view public.project_totals
with (security_invoker = true)
as
select
  projects.id as project_id,
  coalesce(sum(contributions.amount) filter (where contributions.status = 'received'), 0)::bigint as total_received,
  coalesce(sum(contributions.amount) filter (where contributions.status = 'pledged'), 0)::bigint as total_pledged,
  count(contributions.id) filter (where contributions.status = 'received')::bigint as donor_count
from public.projects
left join public.contributions on contributions.project_id = projects.id
group by projects.id;

alter table public.profiles enable row level security;
alter table public.schools enable row level security;
alter table public.school_documents enable row level security;
alter table public.school_change_requests enable row level security;
alter table public.graduation_sets enable row level security;
alter table public.categories enable row level security;
alter table public.projects enable row level security;
alter table public.project_media enable row level security;
alter table public.budget_items enable row level security;
alter table public.project_reviews enable row level security;
alter table public.project_updates enable row level security;
alter table public.project_update_media enable row level security;
alter table public.contributions enable row level security;
alter table public.pledge_messages enable row level security;
alter table public.email_log enable row level security;
alter table public.admin_notes enable row level security;
alter table public.audit_log enable row level security;

insert into storage.buckets (id, name, public)
values
  ('school-documents', 'school-documents', false),
  ('project-media', 'project-media', true),
  ('school-logos', 'school-logos', true)
on conflict (id) do update set public = excluded.public;

create policy alumni_fund_public_media_read
on storage.objects for select
to public
using (bucket_id in ('project-media', 'school-logos'));
