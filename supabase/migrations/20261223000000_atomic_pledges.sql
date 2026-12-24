begin;

do $$
begin
  if to_regclass('public.projects') is null
    or to_regclass('public.contributions') is null
    or to_regclass('public.school_change_requests') is null
    or to_regclass('public.audit_log') is null
    or to_regclass('public.schools') is null then
    raise exception 'Alumni Fund prerequisite tables are missing';
  end if;
  if not exists (select 1 from information_schema.columns where table_schema='public' and table_name='projects' and column_name='target_amount')
    or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='contributions' and column_name='status')
    or not exists (select 1 from information_schema.columns where table_schema='public' and table_name='school_change_requests' and column_name='changes') then
    raise exception 'Alumni Fund prerequisite columns are missing';
  end if;
end;
$$;

grant usage on schema public to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;

create or replace function public.create_pledge_if_available(
  p_reference text,
  p_reply_token text,
  p_project_id uuid,
  p_amount bigint,
  p_visibility text,
  p_full_name text,
  p_graduation_set_id uuid,
  p_receipt_email text,
  p_dedication text,
  p_allow_contact boolean,
  p_is_full_remaining boolean
) returns public.contributions
language plpgsql
security definer
set search_path = public
as $$
declare
  target bigint;
  received bigint;
  pledged bigint;
  created public.contributions;
begin
  select target_amount into target from public.projects where id = p_project_id and status = 'active' for update;
  if not found then raise exception using errcode = 'P0002', message = 'Project not found'; end if;
  select coalesce(sum(amount) filter (where status = 'received'), 0),
         coalesce(sum(amount) filter (where status = 'pledged'), 0)
    into received, pledged from public.contributions where project_id = p_project_id;
  if p_amount < least(50000, target - received - pledged) then
    raise exception using errcode = '22023', message = 'Pledge is below the minimum amount';
  end if;
  if p_amount > target - received - pledged
     or (p_is_full_remaining and p_amount <> target - received - pledged) then
    raise exception using errcode = 'P0001', message = 'The remaining amount was taken by another pledge';
  end if;
  insert into public.contributions(reference, reply_token, project_id, amount, visibility, full_name,
    graduation_set_id, receipt_email, phone, dedication, allow_contact)
  values (p_reference, p_reply_token, p_project_id, p_amount, p_visibility, p_full_name,
    p_graduation_set_id, p_receipt_email, null, p_dedication, p_allow_contact)
  returning * into created;
  return created;
end;
$$;

revoke all on function public.create_pledge_if_available(text,text,uuid,bigint,text,text,uuid,text,text,boolean,boolean) from public, anon, authenticated;
grant execute on function public.create_pledge_if_available(text,text,uuid,bigint,text,text,uuid,text,text,boolean,boolean) to service_role;

create or replace function public.resolve_school_change_request(
  p_request_id uuid,
  p_actor_id uuid,
  p_decision text,
  p_note text
) returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  request_row public.school_change_requests;
  change_item jsonb;
  field_name text;
begin
  if p_decision not in ('approve', 'reject') then
    raise exception using errcode = '22023', message = 'Invalid decision';
  end if;
  select * into request_row from public.school_change_requests where id = p_request_id for update;
  if not found then raise exception using errcode = 'P0002', message = 'Change request not found'; end if;
  if request_row.status <> 'pending' then raise exception using errcode = 'P0001', message = 'Change request is already resolved'; end if;
  if p_decision = 'reject' and nullif(trim(p_note), '') is null then
    raise exception using errcode = '22023', message = 'Note is required';
  end if;
  if p_decision = 'approve' then
    for change_item in select value from jsonb_array_elements(coalesce(request_row.changes, '[]'::jsonb)) loop
      field_name := change_item->>'field';
      case field_name
        when 'name' then update public.schools set name = change_item->>'to' where id = request_row.school_id;
        when 'address' then update public.schools set address = change_item->>'to' where id = request_row.school_id;
        when 'contactName' then update public.schools set contact_name = change_item->>'to' where id = request_row.school_id;
        when 'contactRole' then update public.schools set contact_role = change_item->>'to' where id = request_row.school_id;
        when 'email' then update public.schools set contact_email = change_item->>'to' where id = request_row.school_id;
        when 'phone' then update public.schools set contact_phone = change_item->>'to' where id = request_row.school_id;
      end case;
    end loop;
  end if;
  update public.school_change_requests
    set status = case when p_decision = 'approve' then 'approved' else 'rejected' end,
        admin_note = nullif(trim(p_note), ''), resolved_at = now(), resolved_by = p_actor_id
    where id = request_row.id;
  insert into public.audit_log(actor_id, action, target_type, target_id, details)
    values (p_actor_id, 'school_change_' || p_decision, 'school_change_request', request_row.id,
      jsonb_build_object('note', nullif(trim(p_note), ''), 'changes', request_row.changes));
  return case when p_decision = 'approve' then 'approved' else 'rejected' end;
end;
$$;

revoke all on function public.resolve_school_change_request(uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function public.resolve_school_change_request(uuid,uuid,text,text) to service_role;

commit;
