-- The "Help and FAQs" and "Terms and privacy" pages, written by admins.
-- Safe to run more than once: it never overwrites text already saved.
create table if not exists public.site_pages (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug in ('help', 'terms')),
  sections jsonb not null default '[]'::jsonb check (jsonb_typeof(sections) = 'array'),
  updated_by uuid references public.profiles (id) on delete set null,
  updated_at timestamptz
);

alter table public.site_pages enable row level security;
grant all privileges on public.site_pages to service_role;

insert into public.site_pages (slug) values ('help'), ('terms')
on conflict (slug) do nothing;
