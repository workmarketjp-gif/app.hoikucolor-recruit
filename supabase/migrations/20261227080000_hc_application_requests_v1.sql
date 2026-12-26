-- Hoiku Color application requests for Hello Work (external) jobs.
-- Shared Supabase project: kcmmpjyngcysdfbumchk
--
-- Design notes (read before changing this file):
-- - An application request is NOT a formal application. Hoiku Color reviews the
--   request and guides the candidate; the formal application happens only after
--   the facility registers and the candidate applies directly (or via Hello Work).
-- - Job fields are snapshotted server-side from hc_external_job_public_feed at
--   submit time. Client-supplied job data is never trusted.
-- - Email goes through the existing public.hc_email_outbox queue, dispatched by
--   the hc-email-dispatch Edge Function + pg_cron in app.hoikupoppy.ai. The
--   outbox requires a real (organization_id, facility_id) pair, which an
--   unclaimed Hello Work job does not have, so the enqueue is gated by the
--   hc_application_request_mail_config singleton: an operator designates the
--   Hoiku Color operations facility/org and enables sending. Until then the
--   request is saved first and notifications stay 'pending' (never lost).
--   The live send path (runtime enabled, RESEND_API_KEY, Edge Function
--   deployed) still needs a live check; see the PR description.
-- - Automatic contact to the facility stays DISABLED until the Hello Work
--   terms and legal review are complete. Nothing in this migration contacts
--   a facility, and no facility ever sees a request before the candidate's
--   formal application and consent.
-- - Personal data retention and deletion follow the existing hc_applications
--   handling (see the account-deletion migration); no new retention rule is
--   introduced here.

create sequence if not exists public.hc_application_request_number_seq;

create table if not exists public.hc_application_requests (
  id uuid primary key default gen_random_uuid(),
  -- Request number, e.g. HCR-20261227-0001. Unique across all requests.
  request_number text not null unique,
  -- Clerk user id of the candidate (same convention as hc_jobseeker_profiles.clerk_user_id).
  user_id text not null,
  -- The external job id (hc_external_job_sources.id). No foreign key: the same
  -- column would need to cover canonical hc_jobs rows too, so the submit RPC
  -- validates the job against hc_external_job_public_feed instead.
  job_id uuid not null,
  hellowork_job_number text,
  job_source text not null default 'hellowork' check (job_source in ('hellowork')),
  company_name text,
  facility_name text not null,
  job_title text not null,
  employment_type text,
  location text,
  job_url text,
  applicant_name text not null,
  applicant_kana text not null,
  email text not null,
  phone text,
  qualifications text,
  experience_years numeric,
  preferred_start_date date,
  preferred_conditions text,
  message text,
  privacy_consent_at timestamptz,
  contact_consent_at timestamptz,
  consent_version text not null default '1',
  -- Operator status (12 stages). See hc_application_request_status_history.
  status text not null default 'new' check (status in (
    'new', 'reviewing', 'waiting_contact', 'contacted', 'waiting_registration',
    'registered', 'formal_applied', 'interview', 'hired', 'declined', 'closed', 'done'
  )),
  -- Email queue state. 'pending' = not yet queued (mail not configured or
  -- enqueue failed); 'queued' = row in hc_email_outbox; 'sent'/'failed' are
  -- updated by the dispatcher via the outbox, not by this app.
  admin_notification_status text not null default 'pending' check (admin_notification_status in ('pending', 'queued', 'sent', 'failed')),
  applicant_notification_status text not null default 'pending' check (applicant_notification_status in ('pending', 'queued', 'sent', 'failed')),
  notification_error text,
  -- Operator-only fields. Never returned by the jobseeker RPCs.
  admin_notes text,
  assigned_to text,
  next_action_date date,
  -- Idempotency key supplied by the client (one per form open). Lets a
  -- double submit / retry return the same request instead of a duplicate.
  idempotency_key text,
  withdrawn_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- One live request per candidate per job. A withdrawn request frees the slot,
-- so the candidate may request again after withdrawing.
create unique index if not exists hc_application_requests_user_job_live_unique
  on public.hc_application_requests(user_id, job_id)
  where withdrawn_at is null;

create unique index if not exists hc_application_requests_user_idempotency_unique
  on public.hc_application_requests(user_id, idempotency_key)
  where idempotency_key is not null;

create index if not exists hc_application_requests_user_created_idx
  on public.hc_application_requests(user_id, created_at desc);
create index if not exists hc_application_requests_status_created_idx
  on public.hc_application_requests(status, created_at desc);

alter table public.hc_application_requests enable row level security;

-- Candidates read only their own rows. Writes go through SECURITY DEFINER
-- RPCs only; there is deliberately no insert/update/delete policy for
-- authenticated users. Operators read/write through future admin RPCs
-- (SECURITY DEFINER, service_role bypasses RLS); the admin UI is not part
-- of this migration.
drop policy if exists hc_application_requests_select_own on public.hc_application_requests;
create policy hc_application_requests_select_own
on public.hc_application_requests for select to authenticated
using (user_id = (auth.jwt() ->> 'sub'));

revoke all on public.hc_application_requests from public, anon;
grant select on public.hc_application_requests to authenticated;

create table if not exists public.hc_application_request_status_history (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.hc_application_requests(id) on delete cascade,
  from_status text,
  to_status text not null,
  -- Clerk user id of the operator, or 'system' for automatic transitions.
  changed_by text not null default 'system',
  note text,
  next_action_date date,
  created_at timestamptz not null default now()
);

create index if not exists hc_application_request_status_history_request_idx
  on public.hc_application_request_status_history(request_id, created_at desc);

alter table public.hc_application_request_status_history enable row level security;

revoke all on public.hc_application_request_status_history from public, anon, authenticated;

-- Mail configuration for application-request notifications. The singleton row
-- is seeded disabled with no facility: an operator must designate the Hoiku
-- Color operations (organization_id, facility_id) pair and set enabled=true
-- before any request email is queued. The pair must reference a real
-- ho_facilities row (foreign key), because hc_email_outbox requires it.
create table if not exists public.hc_application_request_mail_config (
  singleton boolean primary key default true check (singleton),
  organization_id uuid,
  facility_id uuid,
  admin_email text not null default 'hoikucolor@gmail.com',
  enabled boolean not null default false,
  updated_at timestamptz not null default now(),
  foreign key (facility_id, organization_id)
    references public.ho_facilities(id, organization_id) on delete set null
);

insert into public.hc_application_request_mail_config (singleton)
values (true)
on conflict (singleton) do nothing;

alter table public.hc_application_request_mail_config enable row level security;

revoke all on public.hc_application_request_mail_config from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Helpers (ho_private, never granted to authenticated)
-- ---------------------------------------------------------------------------

-- Snapshot an available Hello Work job for the request flow. Returns null
-- when the job is not an available external Hello Work posting.
create or replace function ho_private.hc_application_request_job_snapshot(p_job_id uuid)
returns public.hc_application_requests
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_snapshot public.hc_application_requests;
begin
  select
    null::uuid,
    null::text,
    null::text,
    e.id,
    e.source_job_id,
    'hellowork',
    e.organization_name,
    e.facility_name,
    e.title,
    e.employment_type,
    nullif(btrim(coalesce(e.prefecture, '') || ' ' || coalesce(e.city, '')), ''),
    e.source_url,
    null::text, null::text, null::text, null::text, null::text,
    null::numeric, null::date, null::text, null::text,
    null::timestamptz, null::timestamptz, '1',
    'new', 'pending', 'pending', null::text,
    null::text, null::text, null::date, null::text,
    null::timestamptz, null::timestamptz, null::timestamptz
  into v_snapshot
  from public.hc_external_job_public_feed e
  where e.id = p_job_id
    and e.source = 'hellowork';
  return v_snapshot;
end;
$$;

revoke all on function ho_private.hc_application_request_job_snapshot(uuid) from public, anon, authenticated;

-- Queue the two notification emails for a saved request through the existing
-- hc_email_outbox. Never raises: the request is already saved, and a failed
-- enqueue must not lose it. Returns true when both rows were queued.
-- The admin email contains NO applicant personal data (no name, phone,
-- email, resume); the operator opens the authenticated admin screen instead.
create or replace function ho_private.hc_enqueue_application_request_emails(p_request_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_request public.hc_application_requests;
  v_config record;
  v_admin_subject text;
  v_admin_text text;
  v_admin_html text;
  v_applicant_subject text;
  v_applicant_text text;
  v_applicant_html text;
  v_received_jst text;
  v_admin_link text;
  v_queued boolean := false;
begin
  select * into v_request from public.hc_application_requests where id = p_request_id;
  if v_request.id is null then return false; end if;

  select organization_id, facility_id, admin_email, enabled
    into v_config
  from public.hc_application_request_mail_config
  where singleton = true;

  if v_config.enabled is not true or v_config.organization_id is null or v_config.facility_id is null then
    update public.hc_application_requests
      set notification_error = 'mail facility not configured',
          updated_at = now()
      where id = p_request_id;
    return false;
  end if;

  v_received_jst := to_char(v_request.created_at at time zone 'Asia/Tokyo', 'YYYY年MM月DD日 HH24:MI');
  -- TODO(admin-ui): the admin request-detail path is not final yet (the
  -- operations admin screen location is still being confirmed). Update this
  -- link when the admin UI lands.
  v_admin_link := 'https://admin.hoikuoffice.jp/color/requests/' || v_request.id::text;

  v_admin_subject := '【Hoiku Color】新規応募リクエスト｜' || v_request.facility_name || '｜' || v_request.job_title;
  v_admin_text := '新規の応募リクエストを受け付けました。' || E'\n'
    || '受付番号：' || v_request.request_number || E'\n'
    || '受付日時：' || v_received_jst || E'\n'
    || '法人名：' || coalesce(v_request.company_name, '未記載') || E'\n'
    || '施設名：' || v_request.facility_name || E'\n'
    || '勤務地：' || coalesce(v_request.location, '未記載') || E'\n'
    || '募集職種：' || v_request.job_title || E'\n'
    || '雇用形態：' || coalesce(v_request.employment_type, '未記載') || E'\n'
    || 'ハローワーク求人番号：' || coalesce(v_request.hellowork_job_number, '未記載') || E'\n'
    || '求人詳細URL：' || coalesce(v_request.job_url, '未記載') || E'\n'
    || '応募詳細：' || v_admin_link || E'\n'
    || '求職者の氏名・連絡先などの個人情報はメールに記載していません。認証済みの管理画面からご確認ください。';
  v_admin_html := '<p>新規の応募リクエストを受け付けました。</p>'
    || '<p>受付番号：' || ho_private.html_escape(v_request.request_number) || '<br>'
    || '受付日時：' || ho_private.html_escape(v_received_jst) || '<br>'
    || '法人名：' || ho_private.html_escape(coalesce(v_request.company_name, '未記載')) || '<br>'
    || '施設名：' || ho_private.html_escape(v_request.facility_name) || '<br>'
    || '勤務地：' || ho_private.html_escape(coalesce(v_request.location, '未記載')) || '<br>'
    || '募集職種：' || ho_private.html_escape(v_request.job_title) || '<br>'
    || '雇用形態：' || ho_private.html_escape(coalesce(v_request.employment_type, '未記載')) || '<br>'
    || 'ハローワーク求人番号：' || ho_private.html_escape(coalesce(v_request.hellowork_job_number, '未記載')) || '<br>'
    || '求人詳細URL：' || ho_private.html_escape(coalesce(v_request.job_url, '未記載')) || '</p>'
    || '<p><a href="' || v_admin_link || '">管理画面で応募詳細を確認する</a></p>'
    || '<p>求職者の氏名・連絡先などの個人情報はメールに記載していません。認証済みの管理画面からご確認ください。</p>';

  v_applicant_subject := '【Hoiku Color】応募リクエストを受け付けました｜' || v_request.facility_name;
  v_applicant_text := v_request.applicant_name || ' 様' || E'\n'
    || '応募リクエストを受け付けました。' || E'\n'
    || '受付番号：' || v_request.request_number || E'\n'
    || '施設名：' || v_request.facility_name || E'\n'
    || '募集職種：' || v_request.job_title || E'\n'
    || 'Hoiku Colorが内容を確認し、今後のお手続きをご案内します。この時点では園への正式な応募は完了していません。' || E'\n'
    || '応募の状況はマイページの応募管理からご確認いただけます。https://app.hoikucolor.jp/applications';
  v_applicant_html := '<p>' || ho_private.html_escape(v_request.applicant_name) || ' 様</p>'
    || '<p>応募リクエストを受け付けました。</p>'
    || '<p>受付番号：' || ho_private.html_escape(v_request.request_number) || '<br>'
    || '施設名：' || ho_private.html_escape(v_request.facility_name) || '<br>'
    || '募集職種：' || ho_private.html_escape(v_request.job_title) || '</p>'
    || '<p>Hoiku Colorが内容を確認し、今後のお手続きをご案内します。この時点では園への正式な応募は完了していません。</p>'
    || '<p><a href="https://app.hoikucolor.jp/applications">応募管理で状況を確認する</a></p>';

  begin
    insert into public.hc_email_outbox (
      organization_id, facility_id, application_id, event_key,
      to_email, subject, html_body, text_body
    ) values (
      v_config.organization_id, v_config.facility_id, null,
      'application-request-admin:' || v_request.id::text,
      lower(trim(v_config.admin_email)),
      v_admin_subject, v_admin_html, v_admin_text
    ) on conflict (event_key) do nothing;

    insert into public.hc_email_outbox (
      organization_id, facility_id, application_id, event_key,
      to_email, subject, html_body, text_body
    ) values (
      v_config.organization_id, v_config.facility_id, null,
      'application-request-applicant:' || v_request.id::text,
      lower(trim(v_request.email)),
      v_applicant_subject, v_applicant_html, v_applicant_text
    ) on conflict (event_key) do nothing;

    update public.hc_application_requests
      set admin_notification_status = 'queued',
          applicant_notification_status = 'queued',
          notification_error = null,
          updated_at = now()
      where id = p_request_id;
    v_queued := true;
  exception when others then
    update public.hc_application_requests
      set notification_error = left(sqlerrm, 500),
          updated_at = now()
      where id = p_request_id;
    v_queued := false;
  end;

  return v_queued;
end;
$$;

revoke all on function ho_private.hc_enqueue_application_request_emails(uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Jobseeker RPCs (SECURITY DEFINER; the client never touches the tables)
-- ---------------------------------------------------------------------------

-- The job snapshot the request form shows. Null when the job is not an
-- available Hello Work posting. Job fields come from the public feed only.
create or replace function public.hc_jobseeker_get_application_request_target(p_job_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id text := auth.jwt() ->> 'sub';
  v_snapshot public.hc_application_requests;
begin
  if v_user_id is null or btrim(v_user_id) = '' then
    raise exception 'authentication required';
  end if;
  v_snapshot := ho_private.hc_application_request_job_snapshot(p_job_id);
  if v_snapshot.job_id is null then return null; end if;
  return jsonb_build_object(
    'job_id', v_snapshot.job_id,
    'job_source', v_snapshot.job_source,
    'hellowork_job_number', v_snapshot.hellowork_job_number,
    'company_name', v_snapshot.company_name,
    'facility_name', v_snapshot.facility_name,
    'job_title', v_snapshot.job_title,
    'employment_type', v_snapshot.employment_type,
    'location', v_snapshot.location,
    'job_url', v_snapshot.job_url
  );
end;
$$;

revoke all on function public.hc_jobseeker_get_application_request_target(uuid) from public;
grant execute on function public.hc_jobseeker_get_application_request_target(uuid) to authenticated;

-- Submit an application request. Saves first, then queues email (best
-- effort). Returns the request with created=true on a new insert, or the
-- existing request with created=false when the same candidate already has
-- a live request for this job (idempotent: no duplicate is created).
create or replace function public.hc_jobseeker_submit_application_request(
  p_job_id uuid,
  p_applicant_name text,
  p_applicant_name_kana text,
  p_email text,
  p_phone text default null,
  p_qualifications text default null,
  p_experience_years numeric default null,
  p_preferred_start_date date default null,
  p_preferred_conditions text default null,
  p_message text default null,
  p_privacy_consent boolean default false,
  p_contact_consent boolean default false,
  p_consent_version text default '1',
  p_idempotency_key text default null
) returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id text := auth.jwt() ->> 'sub';
  v_snapshot public.hc_application_requests;
  v_existing public.hc_application_requests;
  v_request public.hc_application_requests;
  v_request_number text;
  v_recent_count integer;
begin
  if v_user_id is null or btrim(v_user_id) = '' then
    raise exception 'authentication required';
  end if;
  if p_applicant_name is null or btrim(p_applicant_name) = '' then
    raise exception 'applicant name is required';
  end if;
  if p_applicant_name_kana is null or btrim(p_applicant_name_kana) = '' then
    raise exception 'applicant kana is required';
  end if;
  if p_email is null or btrim(p_email) = '' or p_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'valid email is required';
  end if;
  if p_privacy_consent is not true then
    raise exception 'privacy consent is required';
  end if;
  if p_contact_consent is not true then
    raise exception 'contact consent is required';
  end if;
  if p_experience_years is not null and (p_experience_years < 0 or p_experience_years > 60) then
    raise exception 'experience years out of range';
  end if;

  -- Spam / burst guard: at most 5 new requests per candidate per 24 hours.
  select count(*) into v_recent_count
  from public.hc_application_requests r
  where r.user_id = v_user_id
    and r.created_at >= now() - interval '24 hours';
  if v_recent_count >= 5 then
    raise exception 'too many requests';
  end if;

  -- The job snapshot is re-derived server-side; client fields are ignored.
  v_snapshot := ho_private.hc_application_request_job_snapshot(p_job_id);
  if v_snapshot.job_id is null then
    raise exception 'job is not available for application requests';
  end if;

  -- Idempotency: an existing live request (or the same idempotency key)
  -- returns the same request instead of creating a duplicate.
  if p_idempotency_key is not null and btrim(p_idempotency_key) <> '' then
    select * into v_existing
    from public.hc_application_requests r
    where r.user_id = v_user_id
      and r.idempotency_key = p_idempotency_key
      and r.withdrawn_at is null
    limit 1;
  end if;
  if v_existing.id is null then
    select * into v_existing
    from public.hc_application_requests r
    where r.user_id = v_user_id
      and r.job_id = p_job_id
      and r.withdrawn_at is null
    limit 1;
  end if;
  if v_existing.id is not null then
    return jsonb_build_object(
      'request_id', v_existing.id,
      'request_number', v_existing.request_number,
      'status', v_existing.status,
      'created', false
    );
  end if;

  v_request_number := 'HCR-' || to_char((now() at time zone 'Asia/Tokyo'), 'YYYYMMDD')
    || '-' || lpad(nextval('public.hc_application_request_number_seq')::text, 4, '0');

  insert into public.hc_application_requests (
    request_number, user_id, job_id,
    hellowork_job_number, job_source, company_name, facility_name, job_title,
    employment_type, location, job_url,
    applicant_name, applicant_kana, email, phone,
    qualifications, experience_years, preferred_start_date,
    preferred_conditions, message,
    privacy_consent_at, contact_consent_at, consent_version,
    status, idempotency_key
  ) values (
    v_request_number, v_user_id, p_job_id,
    v_snapshot.hellowork_job_number, v_snapshot.job_source, v_snapshot.company_name,
    v_snapshot.facility_name, v_snapshot.job_title,
    v_snapshot.employment_type, v_snapshot.location, v_snapshot.job_url,
    btrim(p_applicant_name), btrim(p_applicant_name_kana), lower(btrim(p_email)),
    nullif(btrim(p_phone), ''), nullif(btrim(p_qualifications), ''),
    p_experience_years, p_preferred_start_date,
    nullif(btrim(p_preferred_conditions), ''), nullif(btrim(p_message), ''),
    now(), now(), coalesce(nullif(btrim(p_consent_version), ''), '1'),
    'new', nullif(btrim(p_idempotency_key), '')
  )
  returning * into v_request;

  insert into public.hc_application_request_status_history (
    request_id, from_status, to_status, changed_by
  ) values (v_request.id, null, 'new', v_user_id);

  -- Email is best effort: the request is already saved, so a mail failure
  -- (not configured, outbox error) never loses the request.
  perform ho_private.hc_enqueue_application_request_emails(v_request.id);

  return jsonb_build_object(
    'request_id', v_request.id,
    'request_number', v_request.request_number,
    'status', v_request.status,
    'created', true
  );
end;
$$;

revoke all on function public.hc_jobseeker_submit_application_request(uuid,text,text,text,text,text,numeric,date,text,text,boolean,boolean,text,text) from public;
grant execute on function public.hc_jobseeker_submit_application_request(uuid,text,text,text,text,text,numeric,date,text,text,boolean,boolean,text,text) to authenticated;

-- Candidate-visible list. Operator-only columns (admin_notes, assigned_to,
-- next_action_date) are never returned. seeker_status maps the 12 operator
-- stages to the 5 candidate-facing stages.
create or replace function public.hc_jobseeker_list_application_requests()
returns table (
  id uuid,
  request_number text,
  job_id uuid,
  facility_name text,
  job_title text,
  employment_type text,
  location text,
  status text,
  seeker_status text,
  created_at timestamptz,
  updated_at timestamptz,
  withdrawn_at timestamptz,
  can_withdraw boolean
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select
    r.id,
    r.request_number,
    r.job_id,
    r.facility_name,
    r.job_title,
    r.employment_type,
    r.location,
    r.status,
    case r.status
      when 'new' then 'request_received'
      when 'reviewing' then 'reviewing'
      when 'waiting_contact' then 'waiting_facility'
      when 'contacted' then 'waiting_facility'
      when 'waiting_registration' then 'waiting_facility'
      when 'registered' then 'can_apply'
      when 'formal_applied' then 'can_apply'
      when 'interview' then 'can_apply'
      else 'closed'
    end,
    r.created_at,
    r.updated_at,
    r.withdrawn_at,
    r.withdrawn_at is null and r.status in ('new', 'reviewing', 'waiting_contact')
  from public.hc_application_requests r
  where r.user_id = (auth.jwt() ->> 'sub')
  order by r.created_at desc;
$$;

revoke all on function public.hc_jobseeker_list_application_requests() from public;
grant execute on function public.hc_jobseeker_list_application_requests() to authenticated;

-- Withdraw a request. Only the owner, and only before the operator has
-- progressed past the early stages. The row is kept (status 'done' +
-- withdrawn_at) so the history stays auditable, and the candidate may
-- request the same job again afterwards.
create or replace function public.hc_jobseeker_withdraw_application_request(p_request_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id text := auth.jwt() ->> 'sub';
  v_row public.hc_application_requests;
begin
  if v_user_id is null or btrim(v_user_id) = '' then
    raise exception 'authentication required';
  end if;
  select * into v_row
  from public.hc_application_requests r
  where r.id = p_request_id
    and r.user_id = v_user_id
    and r.withdrawn_at is null;
  if v_row.id is null then return false; end if;
  if v_row.status not in ('new', 'reviewing', 'waiting_contact') then return false; end if;

  update public.hc_application_requests
    set status = 'done', withdrawn_at = now(), updated_at = now()
    where id = p_request_id;

  insert into public.hc_application_request_status_history (
    request_id, from_status, to_status, changed_by, note
  ) values (p_request_id, v_row.status, 'done', v_user_id, '求職者による取り下げ');

  return true;
end;
$$;

revoke all on function public.hc_jobseeker_withdraw_application_request(uuid) from public;
grant execute on function public.hc_jobseeker_withdraw_application_request(uuid) to authenticated;

-- Re-run the email enqueue for a request (owner only). Idempotent: the
-- outbox insert uses a stable event_key with ON CONFLICT DO NOTHING, so a
-- retry never sends a duplicate.
create or replace function public.hc_jobseeker_retry_application_request_notifications(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user_id text := auth.jwt() ->> 'sub';
  v_row public.hc_application_requests;
  v_queued boolean;
begin
  if v_user_id is null or btrim(v_user_id) = '' then
    raise exception 'authentication required';
  end if;
  select * into v_row
  from public.hc_application_requests r
  where r.id = p_request_id
    and r.user_id = v_user_id;
  if v_row.id is null then
    raise exception 'request not found';
  end if;
  v_queued := ho_private.hc_enqueue_application_request_emails(p_request_id);
  select admin_notification_status, applicant_notification_status, notification_error
    into v_row.admin_notification_status, v_row.applicant_notification_status, v_row.notification_error
  from public.hc_application_requests r where r.id = p_request_id;
  return jsonb_build_object(
    'queued', v_queued,
    'admin_notification_status', v_row.admin_notification_status,
    'applicant_notification_status', v_row.applicant_notification_status,
    'notification_error', v_row.notification_error
  );
end;
$$;

revoke all on function public.hc_jobseeker_retry_application_request_notifications(uuid) from public;
grant execute on function public.hc_jobseeker_retry_application_request_notifications(uuid) to authenticated;
