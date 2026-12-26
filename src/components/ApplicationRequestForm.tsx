import { useEffect, useRef, useState } from 'react';
import { track } from '../lib/analytics';
import {
  describeApplicationRequestError,
  getApplicationRequestTarget,
  submitApplicationRequest,
  type ApplicationRequestTarget,
} from '../lib/applicationRequestRepository';
import { getProfile, type Job, type JobseekerProfile } from '../lib/recruitRepository';
import './ApplicationRequestForm.css';

/**
 * Application request form for Hello Work (external) jobs.
 *
 * This is NOT a formal application: Hoiku Color reviews the request and
 * guides the candidate. The explanation below says so in plain words, and
 * the submit RPC snapshots the job server-side, so nothing the candidate
 * sees here is trusted as job data.
 */
const EXPLANATION =
  'こちらの求人はハローワークの公開求人です。応募リクエストを送信すると、Hoiku Colorが内容を確認し、今後のお手続きをご案内します。この時点では園への正式な応募は完了していません。ハローワークから直接応募することも可能です。';

const CONSENT_VERSION = '1';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Fields = {
  name: string;
  kana: string;
  email: string;
  phone: string;
  qualifications: string;
  experienceYears: string;
  preferredStartMonth: string;
  preferredConditions: string;
  message: string;
};

const emptyFields: Fields = {
  name: '',
  kana: '',
  email: '',
  phone: '',
  qualifications: '',
  experienceYears: '',
  preferredStartMonth: '',
  preferredConditions: '',
  message: '',
};

type Props = {
  job: Job;
  onCancel: () => void;
  /** The request was saved. The parent refreshes 応募管理 and closes the form. */
  onSubmitted: (requestNumber: string) => void;
};

function draftKey(jobId: string) {
  return `hc-application-request-draft:${jobId}`;
}

function readDraft(jobId: string): Partial<Fields> | null {
  try {
    const raw = sessionStorage.getItem(draftKey(jobId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Fields>;
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function profileFields(profile: JobseekerProfile | null): Partial<Fields> {
  if (!profile) return {};
  return {
    name: profile.name ?? '',
    kana: profile.name_kana ?? '',
    email: profile.email ?? '',
    phone: profile.phone ?? '',
    qualifications: (profile.qualifications ?? []).join('、'),
    experienceYears:
      profile.years_of_experience === null || profile.years_of_experience === undefined
        ? ''
        : String(profile.years_of_experience),
    preferredStartMonth: profile.desired_start_date ? profile.desired_start_date.slice(0, 7) : '',
  };
}

export function ApplicationRequestForm({ job, onCancel, onSubmitted }: Props) {
  const [target, setTarget] = useState<ApplicationRequestTarget | null>(null);
  const [targetState, setTargetState] = useState<'loading' | 'ready' | 'unavailable' | 'error'>('loading');
  const [fields, setFields] = useState<Fields>(() => ({ ...emptyFields, ...readDraft(job.id) }));
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [privacyConsent, setPrivacyConsent] = useState(false);
  const [contactConsent, setContactConsent] = useState(false);
  const [triedSubmit, setTriedSubmit] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ requestNumber: string; created: boolean } | null>(null);
  const idempotencyKeyRef = useRef<string | null>(null);
  const draftLoadedRef = useRef(false);

  if (idempotencyKeyRef.current === null) {
    idempotencyKeyRef.current =
      typeof crypto !== 'undefined' && 'randomUUID' in crypto
        ? crypto.randomUUID()
        : `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }

  // The job snapshot comes from the server; the card's copy is never trusted.
  useEffect(() => {
    let cancelled = false;
    track('hc_application_request_start', { surface: 'job_card' });
    void getApplicationRequestTarget(job.id)
      .then((next) => {
        if (cancelled) return;
        setTarget(next);
        setTargetState(next ? 'ready' : 'unavailable');
      })
      .catch(() => {
        if (!cancelled) setTargetState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [job.id]);

  // Autofill from the saved profile / resume data (once). A saved draft wins
  // over the profile, so half-filled input is never overwritten.
  useEffect(() => {
    let cancelled = false;
    void getProfile()
      .then((profile) => {
        if (cancelled) return;
        setProfileLoaded(true);
        setFields((current) => {
          if (draftLoadedRef.current) return current;
          draftLoadedRef.current = true;
          const fromProfile = profileFields(profile);
          const merged = { ...current };
          (Object.keys(fromProfile) as (keyof Fields)[]).forEach((key) => {
            if (!merged[key] && fromProfile[key]) merged[key] = fromProfile[key] as string;
          });
          return merged;
        });
      })
      .catch(() => {
        if (!cancelled) setProfileLoaded(true);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Keep an unfinished draft in this tab only, so leaving the form does not
  // lose the input. Cleared on a successful submit.
  useEffect(() => {
    if (submitted) return;
    try {
      sessionStorage.setItem(draftKey(job.id), JSON.stringify(fields));
    } catch {
      // Storage can be unavailable (private mode); the form still works.
    }
  }, [fields, job.id, submitted]);

  const edit = (next: Partial<Fields>) => setFields((current) => ({ ...current, ...next }));

  const errors = {
    name: !fields.name.trim() ? '氏名を入力してください。' : null,
    kana: !fields.kana.trim() ? 'ふりがなを入力してください。' : null,
    email: !fields.email.trim()
      ? 'メールアドレスを入力してください。'
      : !EMAIL_PATTERN.test(fields.email.trim())
        ? 'メールアドレスを正しく入力してください。'
        : null,
    experienceYears:
      fields.experienceYears.trim() !== '' &&
      (Number.isNaN(Number(fields.experienceYears)) ||
        Number(fields.experienceYears) < 0 ||
        Number(fields.experienceYears) > 60)
        ? '保育経験年数は0〜60の数字で入力してください。'
        : null,
    consent: !privacyConsent || !contactConsent ? '2つの同意が必要です。' : null,
  };
  const hasError = Object.values(errors).some(Boolean);

  const submit = async () => {
    setTriedSubmit(true);
    if (hasError || submitting || !target) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      const result = await submitApplicationRequest({
        jobId: job.id,
        applicantName: fields.name.trim(),
        applicantKana: fields.kana.trim(),
        email: fields.email.trim(),
        phone: fields.phone.trim() || null,
        qualifications: fields.qualifications.trim() || null,
        experienceYears: fields.experienceYears.trim() === '' ? null : Number(fields.experienceYears),
        preferredStartDate: fields.preferredStartMonth ? `${fields.preferredStartMonth}-01` : null,
        preferredConditions: fields.preferredConditions.trim() || null,
        message: fields.message.trim() || null,
        privacyConsent,
        contactConsent,
        consentVersion: CONSENT_VERSION,
        idempotencyKey: idempotencyKeyRef.current ?? undefined,
      });
      try {
        sessionStorage.removeItem(draftKey(job.id));
      } catch {
        // Ignore storage failures on success.
      }
      track('hc_application_request_complete', { surface: 'job_card' });
      setSubmitted({ requestNumber: result.request_number, created: result.created });
      onSubmitted(result.request_number);
    } catch (err) {
      setSubmitError(describeApplicationRequestError(err));
    } finally {
      setSubmitting(false);
    }
  };

  if (submitted) {
    return (
      <div className="hc-request-form hc-request-done" role="status">
        <h4>応募リクエストを受け付けました</h4>
        {submitted.created ? (
          <p>受付番号：<strong>{submitted.requestNumber}</strong></p>
        ) : (
          <p>すでに同じ求人への応募リクエストがあります。受付番号：<strong>{submitted.requestNumber}</strong></p>
        )}
        <p>Hoiku Colorが内容を確認し、今後のお手続きをご案内します。この時点では園への正式な応募は完了していません。</p>
        <p>応募の状況は、応募管理からご確認いただけます。</p>
        <button className="primary-button" type="button" onClick={onCancel}>閉じる</button>
      </div>
    );
  }

  return (
    <div className="hc-request-form">
      <h4>この園に応募を希望する</h4>
      <p className="hc-request-explanation">{EXPLANATION}</p>

      {targetState === 'loading' && <p className="hc-request-note">求人情報を確認しています…</p>}
      {targetState === 'error' && (
        <p className="form-error" role="alert">求人情報を読み込めませんでした。通信状況を確認して、もう一度お試しください。</p>
      )}
      {targetState === 'unavailable' && (
        <div>
          <p className="form-error" role="alert">この求人は現在、応募リクエストを受け付けていません。ハローワークから直接ご確認ください。</p>
          {job.source_url && (
            <p><a href={job.source_url} target="_blank" rel="noopener noreferrer">ハローワークで応募方法を確認</a></p>
          )}
          <button className="secondary-button" type="button" onClick={onCancel}>閉じる</button>
        </div>
      )}

      {targetState === 'ready' && target && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <dl className="hc-request-job">
            <div><dt>施設名</dt><dd>{target.facility_name}</dd></div>
            {target.company_name && <div><dt>法人名</dt><dd>{target.company_name}</dd></div>}
            <div><dt>募集職種</dt><dd>{target.job_title}</dd></div>
            {target.location && <div><dt>勤務地</dt><dd>{target.location}</dd></div>}
            {target.employment_type && <div><dt>雇用形態</dt><dd>{target.employment_type}</dd></div>}
            {target.hellowork_job_number && <div><dt>ハローワーク求人番号</dt><dd>{target.hellowork_job_number}</dd></div>}
          </dl>

          {profileLoaded && (fields.name || fields.email) && (
            <p className="hc-request-note">マイページに登録済みの情報を自動入力しました。変更がある場合は修正してください。</p>
          )}

          <div className="hc-request-fields">
            <label>
              氏名 <span className="hc-required">必須</span>
              <input type="text" value={fields.name} onChange={(event) => edit({ name: event.target.value })} autoComplete="name" />
            </label>
            {triedSubmit && errors.name && <p className="form-error" role="alert">{errors.name}</p>}
            <label>
              ふりがな <span className="hc-required">必須</span>
              <input type="text" value={fields.kana} onChange={(event) => edit({ kana: event.target.value })} autoComplete="off" />
            </label>
            {triedSubmit && errors.kana && <p className="form-error" role="alert">{errors.kana}</p>}
            <label>
              メールアドレス <span className="hc-required">必須</span>
              <input type="email" value={fields.email} onChange={(event) => edit({ email: event.target.value })} autoComplete="email" inputMode="email" />
            </label>
            {triedSubmit && errors.email && <p className="form-error" role="alert">{errors.email}</p>}
          </div>

          <details className="hc-request-optional">
            <summary>任意項目を入力する（あとからでも大丈夫です）</summary>
            <div className="hc-request-fields">
              <label>
                電話番号
                <input type="tel" value={fields.phone} onChange={(event) => edit({ phone: event.target.value })} autoComplete="tel" inputMode="tel" />
              </label>
              <label>
                保有資格
                <input
                  type="text"
                  value={fields.qualifications}
                  onChange={(event) => edit({ qualifications: event.target.value })}
                  placeholder="例：保育士、幼稚園教諭"
                  autoComplete="off"
                />
              </label>
              <label>
                保育経験年数
                <input
                  type="number"
                  value={fields.experienceYears}
                  onChange={(event) => edit({ experienceYears: event.target.value })}
                  min={0}
                  max={60}
                  step={0.5}
                  inputMode="decimal"
                />
              </label>
              {triedSubmit && errors.experienceYears && <p className="form-error" role="alert">{errors.experienceYears}</p>}
              <label>
                勤務開始希望時期
                <input
                  type="month"
                  value={fields.preferredStartMonth}
                  onChange={(event) => edit({ preferredStartMonth: event.target.value })}
                />
              </label>
              <label>
                希望勤務条件
                <textarea value={fields.preferredConditions} onChange={(event) => edit({ preferredConditions: event.target.value })} rows={2} />
              </label>
              <label>
                メッセージ
                <textarea value={fields.message} onChange={(event) => edit({ message: event.target.value })} rows={3} />
              </label>
            </div>
          </details>

          <fieldset className="hc-request-consents">
            <legend>同意事項</legend>
            <label>
              <input type="checkbox" checked={privacyConsent} onChange={(event) => setPrivacyConsent(event.target.checked)} />
              プライバシーポリシーに同意します
            </label>
            <label>
              <input type="checkbox" checked={contactConsent} onChange={(event) => setContactConsent(event.target.checked)} />
              応募希望に関してHoiku Colorから連絡を受けることに同意します
            </label>
          </fieldset>
          {triedSubmit && errors.consent && <p className="form-error" role="alert">{errors.consent}</p>}

          {submitError && <p className="form-error" role="alert">{submitError}</p>}
          <div className="hc-request-actions">
            <button className="secondary-button" type="button" onClick={onCancel} disabled={submitting}>キャンセル</button>
            <button className="primary-button" type="submit" disabled={submitting}>{submitting ? '送信中…' : '応募リクエストを送る'}</button>
          </div>
        </form>
      )}
    </div>
  );
}
