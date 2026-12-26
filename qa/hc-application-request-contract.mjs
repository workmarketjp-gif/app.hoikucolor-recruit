import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const migration = read('supabase/migrations/20261227080000_hc_application_requests_v1.sql');
const repo = read('src/lib/applicationRequestRepository.ts');
const form = read('src/components/ApplicationRequestForm.tsx');
const jobCard = read('src/components/JobCard.tsx');
const app = read('src/App.tsx');

const fail = (message) => {
  throw new Error(`hc-application-request contract failed: ${message}`);
};
const check = (condition, message) => {
  if (!condition) fail(message);
};

// --- Table and columns (spec section 5) ---
for (const column of [
  'request_number', 'user_id', 'job_id', 'hellowork_job_number', 'job_source',
  'company_name', 'facility_name', 'job_title', 'employment_type', 'location',
  'job_url', 'applicant_name', 'applicant_kana', 'email', 'phone',
  'qualifications', 'experience_years', 'preferred_start_date',
  'preferred_conditions', 'message', 'privacy_consent_at', 'contact_consent_at',
  'consent_version', 'status', 'admin_notification_status',
  'applicant_notification_status', 'admin_notes', 'created_at', 'updated_at',
]) {
  check(migration.includes(column), `hc_application_requests is missing column ${column}`);
}
check(migration.includes('create table if not exists public.hc_application_requests'), 'hc_application_requests table not created');
check(migration.includes('create table if not exists public.hc_application_request_status_history'), 'status history table not created');

// --- Statuses: 12 operator stages, 5 candidate-facing stages ---
for (const status of [
  "'new'", "'reviewing'", "'waiting_contact'", "'contacted'", "'waiting_registration'",
  "'registered'", "'formal_applied'", "'interview'", "'hired'", "'declined'", "'closed'", "'done'",
]) {
  check(migration.includes(status), `operator status ${status} missing`);
}
for (const stage of ['request_received', 'reviewing', 'waiting_facility', 'can_apply', 'closed']) {
  check(migration.includes(`'${stage}'`), `candidate stage ${stage} missing from the list mapping`);
}

// --- RLS: candidates read only their own rows; no direct writes ---
check(/alter table public\.hc_application_requests enable row level security/.test(migration), 'RLS not enabled on hc_application_requests');
check(migration.includes('hc_application_requests_select_own'), 'select-own policy missing');
check(!/create policy hc_application_requests_(insert|update|delete)/.test(migration), 'authenticated users must not write hc_application_requests directly');
check(!/\.from\('hc_application_requests'\)/.test(repo), 'client must not read hc_application_requests directly');
check(!/\.from\('hc_application_requests'\)/.test(app), 'App must not read hc_application_requests directly');
check(migration.includes('grant select on public.hc_application_requests to authenticated'), 'authenticated must only get select on the table');

// --- Submit RPC: validation, server-side snapshot, idempotency, save first ---
const submit = migration.match(/create or replace function public\.hc_jobseeker_submit_application_request\([\s\S]*?\n\$\$;/);
check(submit, 'submit RPC not found');
const submitBody = submit[0];
check(submitBody.includes('authentication required'), 'submit RPC must require authentication');
check(submitBody.includes('privacy consent is required'), 'submit RPC must require privacy consent');
check(submitBody.includes('contact consent is required'), 'submit RPC must require contact consent');
check(submitBody.includes('valid email is required'), 'submit RPC must validate the email');
check(submitBody.includes('too many requests'), 'submit RPC must rate-limit bursts');
check(submitBody.includes('hc_application_request_job_snapshot'), 'submit RPC must snapshot the job server-side');
check(migration.includes('hc_external_job_public_feed'), 'job snapshot must come from the public feed');
check(migration.includes("e.source = 'hellowork'"), 'requests are only for Hello Work jobs');
check(submitBody.includes('hc_application_requests_user_job_live_unique') || submitBody.includes('withdrawn_at is null'), 'duplicate prevention must ignore withdrawn requests');
const insertAt = submitBody.indexOf('insert into public.hc_application_requests');
const enqueueAt = submitBody.indexOf('hc_enqueue_application_request_emails');
check(insertAt > 0 && enqueueAt > insertAt, 'the request must be saved before email is queued');

// --- Email: admin mail carries no applicant personal data; dedup via event_key ---
const enqueue = migration.match(/create or replace function ho_private\.hc_enqueue_application_request_emails\([\s\S]*?\n\$\$;/);
check(enqueue, 'enqueue helper not found');
const enqueueBody = enqueue[0];
const adminStart = enqueueBody.indexOf('v_admin_subject');
const applicantStart = enqueueBody.indexOf('v_applicant_subject');
check(adminStart > 0 && applicantStart > adminStart, 'admin and applicant email sections not found');
const adminSection = enqueueBody.slice(adminStart, applicantStart);
for (const field of ['applicant_name', 'applicant_kana', 'phone', 'email']) {
  check(!adminSection.includes(`v_request.${field}`), `admin email must not contain applicant ${field}`);
}
check(enqueueBody.includes('insert into public.hc_email_outbox'), 'emails must go through the existing hc_email_outbox (no new queue)');
check(enqueueBody.includes('on conflict (event_key) do nothing'), 'outbox insert must dedupe on event_key');
check(enqueueBody.includes('application-request-admin:'), 'admin email event_key missing');
check(enqueueBody.includes('application-request-applicant:'), 'applicant email event_key missing');
check(enqueueBody.includes('【Hoiku Color】新規応募リクエスト｜'), 'admin email subject format wrong');
check(migration.includes("admin_email text not null default 'hoikucolor@gmail.com'"), 'admin notification address must default to hoikucolor@gmail.com');
check(enqueueBody.includes('Asia/Tokyo'), 'receipt time must be Japan time');

// --- Mail is gated: no facility configured means no send, no failure ---
check(migration.includes('hc_application_request_mail_config'), 'mail config table missing');
check(migration.includes('mail facility not configured'), 'enqueue must degrade to pending when mail is not configured');
check(migration.includes('enabled boolean not null default false'), 'mail must be disabled by default');

// --- Facility auto-contact stays off ---
check(!migration.includes('hc_notify_recruitment_managers'), 'no automatic facility contact');
check(!/create trigger.*application_request/i.test(migration), 'no trigger may contact a facility');

// --- List RPC never returns operator-only fields ---
const listFn = migration.match(/create or replace function public\.hc_jobseeker_list_application_requests\(\)[\s\S]*?\n\$\$;/);
check(listFn, 'list RPC not found');
check(!listFn[0].includes('admin_notes'), 'list RPC must not return admin_notes');
check(!listFn[0].includes('assigned_to'), 'list RPC must not return assigned_to');

// --- Withdraw: owner only, early stages only ---
const withdraw = migration.match(/create or replace function public\.hc_jobseeker_withdraw_application_request\([\s\S]*?\n\$\$;/);
check(withdraw, 'withdraw RPC not found');
check(withdraw[0].includes("in ('new', 'reviewing', 'waiting_contact')"), 'withdraw must be limited to early stages');
check(withdraw[0].includes('withdrawn_at = now()'), 'withdraw must record withdrawn_at');

// --- Client: flag-gated button, verbatim explanation, both consents ---
check(jobCard.includes('この園に応募を希望する'), 'JobCard must offer the request button');
check(jobCard.includes('ハローワークで応募方法を確認'), 'JobCard must keep the Hello Work link');
check(jobCard.includes('applicationRequestEnabled()'), 'JobCard request flow must be flag-gated');
check(jobCard.includes('ApplicationRequestForm'), 'JobCard must render the request form');
check(form.includes('こちらの求人はハローワークの公開求人です。応募リクエストを送信すると、Hoiku Colorが内容を確認し、今後のお手続きをご案内します。この時点では園への正式な応募は完了していません。ハローワークから直接応募することも可能です。'), 'form must show the explanation verbatim');
check(form.includes('プライバシーポリシーに同意します'), 'form must ask for privacy consent');
check(form.includes('Hoiku Colorから連絡を受けることに同意します'), 'form must ask for contact consent');
check(form.includes('応募リクエストを送る'), 'form submit button label wrong');
check(form.includes('hc-application-request-draft:'), 'form must keep an unfinished draft');
check(repo.includes("VITE_HC_APPLICATION_REQUEST_ENABLED") && repo.includes("=== 'true'"), 'feature flag must default to off');
check(repo.includes('hc_jobseeker_submit_application_request'), 'repository must submit through the RPC');
check(repo.includes('hc_jobseeker_list_application_requests'), 'repository must list through the RPC');
check(repo.includes('hc_jobseeker_withdraw_application_request'), 'repository must withdraw through the RPC');

// --- Applications view shows requests with the 5 stages and withdraw ---
check(app.includes('応募リクエスト（ハローワークの求人）'), 'Applications view must show requests');
check(app.includes('APPLICATION_REQUEST_SEEKER_STATUS_LABELS'), 'Applications view must use the 5 candidate stages');
check(app.includes('onWithdrawRequest'), 'Applications view must offer withdraw');

console.log('hc-application-request contract passed');
