import { supabase } from './supabase';

/**
 * Application requests for Hello Work (external) jobs.
 *
 * A request is NOT a formal application: Hoiku Color reviews it and guides
 * the candidate. The formal application happens only after the facility
 * registers and the candidate applies directly (or via Hello Work).
 *
 * All writes go through SECURITY DEFINER RPCs; the client never touches
 * hc_application_requests directly. Job fields are snapshotted server-side.
 */

/** Feature flag: the request flow stays hidden until the required filings
 * and terms review are complete. Enable with
 * VITE_HC_APPLICATION_REQUEST_ENABLED=true (default off). */
export function applicationRequestEnabled(): boolean {
  return import.meta.env?.VITE_HC_APPLICATION_REQUEST_ENABLED === 'true';
}

export type ApplicationRequestTarget = {
  job_id: string;
  job_source: string;
  hellowork_job_number: string | null;
  company_name: string | null;
  facility_name: string;
  job_title: string;
  employment_type: string | null;
  location: string | null;
  job_url: string | null;
};

export type ApplicationRequestSubmitInput = {
  jobId: string;
  applicantName: string;
  applicantKana: string;
  email: string;
  phone?: string | null;
  qualifications?: string | null;
  experienceYears?: number | null;
  preferredStartDate?: string | null;
  preferredConditions?: string | null;
  message?: string | null;
  privacyConsent: boolean;
  contactConsent: boolean;
  consentVersion?: string;
  idempotencyKey?: string;
};

export type ApplicationRequestSubmitResult = {
  request_id: string;
  request_number: string;
  status: string;
  /** False when the candidate already had a live request for this job:
   * the existing request is returned instead of a duplicate. */
  created: boolean;
};

/** Candidate-facing stages (5), mapped server-side from the 12 operator stages. */
export type ApplicationRequestSeekerStatus =
  | 'request_received'
  | 'reviewing'
  | 'waiting_facility'
  | 'can_apply'
  | 'closed';

export const APPLICATION_REQUEST_SEEKER_STATUS_LABELS: Record<ApplicationRequestSeekerStatus, string> = {
  request_received: 'リクエスト受付済み',
  reviewing: '確認中',
  waiting_facility: '園からの回答待ち',
  can_apply: '正式応募可能',
  closed: '対応終了',
};

export type ApplicationRequestSummary = {
  id: string;
  request_number: string;
  job_id: string;
  facility_name: string;
  job_title: string;
  employment_type: string | null;
  location: string | null;
  status: string;
  seeker_status: ApplicationRequestSeekerStatus;
  created_at: string;
  updated_at: string;
  withdrawn_at: string | null;
  can_withdraw: boolean;
};

function client() {
  if (!supabase) throw new Error('Supabaseの接続設定がありません。Cloudflareまたはローカルの環境変数を確認してください。');
  return supabase;
}

function errorMessage(err: unknown): string {
  if (err && typeof err === 'object' && 'message' in err && typeof (err as { message: unknown }).message === 'string') {
    return (err as { message: string }).message;
  }
  return '通信状況を確認して、もう一度お試しください。';
}

/** Japanese message for the errors the submit RPC can raise. */
export function describeApplicationRequestError(err: unknown): string {
  const message = errorMessage(err);
  if (message.includes('job is not available')) return 'この求人は現在、応募リクエストを受け付けていません。ハローワークから直接ご確認ください。';
  if (message.includes('too many requests')) return '短時間に複数のリクエストが送信されています。しばらくたってから、もう一度お試しください。';
  if (message.includes('valid email')) return 'メールアドレスを正しく入力してください。';
  if (message.includes('privacy consent')) return 'プライバシーポリシーへの同意が必要です。';
  if (message.includes('contact consent')) return 'Hoiku Colorからの連絡への同意が必要です。';
  if (message.includes('applicant name')) return '氏名を入力してください。';
  if (message.includes('applicant kana')) return 'ふりがなを入力してください。';
  if (message.includes('authentication required')) return 'ログインが必要です。もう一度ログインしてください。';
  if (message.includes('request not found')) return '応募リクエストが見つかりませんでした。';
  return '応募リクエストを送信できませんでした。通信状況を確認して、もう一度お試しください。';
}

export async function getApplicationRequestTarget(jobId: string): Promise<ApplicationRequestTarget | null> {
  const { data, error } = await client().rpc('hc_jobseeker_get_application_request_target', { p_job_id: jobId });
  if (error) throw error;
  if (!data) return null;
  return data as ApplicationRequestTarget;
}

export async function submitApplicationRequest(input: ApplicationRequestSubmitInput): Promise<ApplicationRequestSubmitResult> {
  const { data, error } = await client().rpc('hc_jobseeker_submit_application_request', {
    p_job_id: input.jobId,
    p_applicant_name: input.applicantName,
    p_applicant_name_kana: input.applicantKana,
    p_email: input.email,
    p_phone: input.phone ?? null,
    p_qualifications: input.qualifications ?? null,
    p_experience_years: input.experienceYears ?? null,
    p_preferred_start_date: input.preferredStartDate ?? null,
    p_preferred_conditions: input.preferredConditions ?? null,
    p_message: input.message ?? null,
    p_privacy_consent: input.privacyConsent,
    p_contact_consent: input.contactConsent,
    p_consent_version: input.consentVersion ?? '1',
    p_idempotency_key: input.idempotencyKey ?? null,
  });
  if (error) throw error;
  return data as ApplicationRequestSubmitResult;
}

export async function listApplicationRequests(): Promise<ApplicationRequestSummary[]> {
  const { data, error } = await client().rpc('hc_jobseeker_list_application_requests');
  if (error) throw error;
  return (data || []) as ApplicationRequestSummary[];
}

export async function withdrawApplicationRequest(requestId: string): Promise<boolean> {
  const { data, error } = await client().rpc('hc_jobseeker_withdraw_application_request', {
    p_request_id: requestId,
  });
  if (error) throw error;
  return data === true;
}

export async function retryApplicationRequestNotifications(requestId: string): Promise<{
  queued: boolean;
  admin_notification_status: string;
  applicant_notification_status: string;
  notification_error: string | null;
}> {
  const { data, error } = await client().rpc('hc_jobseeker_retry_application_request_notifications', {
    p_request_id: requestId,
  });
  if (error) throw error;
  return data as {
    queued: boolean;
    admin_notification_status: string;
    applicant_notification_status: string;
    notification_error: string | null;
  };
}
