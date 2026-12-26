import { useEffect, useMemo, useRef, useState } from 'react';
import { EmptyState, InlineError, SkeletonList } from '../components/StateViews';
import { track } from '../lib/analytics';
import {
  CareerApiUnavailableError, deleteCareerConditions, getCareerConditions, getOfficialWageStats, getSalaryMarket, getScenarioJobs, maybe,
  saveCareerConditions, type CareerConditions, type Maybe, type OfficialWageStats, type SalaryMarket, type ScenarioResponse,
} from '../lib/careerRepository';
import {
  differenceFromMedian, formatMan, manText, minimumSampleSize, parseDays, parseManYen, scenarioCopy, scenarioSalaryLine, withYourPosition, type ScenarioId,
} from '../lib/careerSimulation';
import { getJobseekerMatchingPreferences, saveJobseekerMatchingPreferences } from '../lib/profilePreferencesRepository';
import { getProfile, type JobseekerProfile } from '../lib/recruitRepository';
import { listSavedJobsWithStatus } from '../lib/savedJobStatusRepository';
import { CareerCompanion } from './CareerCompanion';
import { errorMessage, useResource } from '../lib/useResource';
import './CareerView.css';

const emptyFields = { salary: '', holidays: '', drop: '', wishHolidays: '', wishSalary: '' };

/**
 * 転職シミュレーター. Three separate measures, never blended: 求人票の募集給与 (SQL aggregate over the
 * published postings), 公的統計の給与実績 (B), and the person's own pay. Typed numbers stay in this
 * component; they are stored only when the person presses 保存 (owner-scoped), and never reach the
 * URL, browser storage, analytics or logs.
 */
export function CareerView({ userKey, profile: shellProfile, profileLoaded }: { userKey: string; profile: JobseekerProfile | null; profileLoaded: boolean }) {
  const base = useResource(
    `career-base:${userKey}`,
    async () => {
      const [profile, preferences, conditions] = await Promise.all([
        getProfile(), getJobseekerMatchingPreferences(),
        maybe(getCareerConditions).catch(() => ({ kind: 'failed' as const })),
      ]);
      return { profile, preferences, conditions };
    },
    '保存した条件を読み込めませんでした。',
  );
  const [fields, setFields] = useState(emptyFields);
  const [area, setArea] = useState({ prefecture: '', employmentType: '' });
  const [salaryWeight, setSalaryWeight] = useState(50);
  const [scenario, setScenario] = useState<ScenarioId>('keep-income');
  const [hydrated, setHydrated] = useState(false);
  const started = useRef(false);

  // Reuse what the person already told us, once: saved comparison conditions, 希望地域, 希望最低月給.
  useEffect(() => {
    if (!base.data || hydrated) return;
    const { profile, preferences, conditions } = base.data;
    const saved: CareerConditions | null = conditions.kind === 'ready' ? conditions.data : null;
    setFields({
      salary: manText(saved?.current_monthly_salary ?? null),
      holidays: saved?.current_annual_holidays?.toString() ?? '',
      drop: manText(saved?.tolerable_salary_drop ?? null),
      wishHolidays: saved?.desired_annual_holidays?.toString() ?? '',
      wishSalary: manText(preferences.desired_monthly_salary_min),
    });
    if (saved) { setScenario(saved.scenario); setSalaryWeight(saved.salary_weight); }
    setArea({ prefecture: preferences.desired_prefectures[0] ?? profile?.prefecture ?? '', employmentType: '' });
    setHydrated(true);
  }, [base.data, hydrated]);

  const market = useResource(
    hydrated ? `career-market:${userKey}:${area.prefecture}:${area.employmentType}` : null,
    () => maybe(() => getSalaryMarket(area.prefecture, area.employmentType)),
    '求人の相場を読み込めませんでした。',
  );
  const official = useResource(
    hydrated ? `career-official:${userKey}:${area.prefecture}` : null,
    () => maybe(() => getOfficialWageStats(area.prefecture)),
    '公的統計を読み込めませんでした。',
  );

  const input = {
    salary: parseManYen(fields.salary),
    holidays: parseDays(fields.holidays),
    drop: parseManYen(fields.drop),
    wishHolidays: parseDays(fields.wishHolidays),
    wishSalary: parseManYen(fields.wishSalary),
  };
  const edit = (next: Partial<typeof fields>) => {
    setFields((current) => ({ ...current, ...next }));
    if (!started.current) { started.current = true; track('hc_career_started'); }
  };

  const marketData = market.data?.kind === 'ready' ? market.data.data : null;
  const facets = marketData?.facets;
  const prefectureOptions = useMemo(() => {
    const options = new Map((facets?.coverage ?? []).map((row) => [row.prefecture, row.count]));
    if (area.prefecture && !options.has(area.prefecture)) options.set(area.prefecture, 0);
    return [...options.entries()].sort(([a], [b]) => a.localeCompare(b, 'ja'));
  }, [facets, area.prefecture]);

  const salaryLine = scenarioSalaryLine(scenario, input.salary, input.drop, input.wishSalary);
  const holidayMoreThan = input.holidays;
  const holidayAtLeast = input.wishHolidays;

  const scenarioState = useScenario(
    hydrated && marketData !== null,
    { scenario, prefecture: area.prefecture, employmentType: area.employmentType, salaryLine, holidayMoreThan, holidayAtLeast, salaryWeight },
  );

  // The hope slider writes the same 希望の最低月給 field as the form above; saving stores it
  // as the matching preference so match order can use it. Nothing is saved until this runs.
  const [wishSaveState, setWishSaveState] = useState<'idle' | 'working' | 'saved' | 'error'>('idle');
  const [wishSaveError, setWishSaveError] = useState<string | null>(null);
  const saveWishSalary = async (yen: number) => {
    if (!base.data) return;
    setWishSaveState('working'); setWishSaveError(null);
    try {
      const next = { ...base.data.preferences, desired_monthly_salary_min: yen };
      await saveJobseekerMatchingPreferences(next);
      base.setData({ ...base.data, preferences: next });
      setWishSaveState('saved');
    } catch (err) {
      setWishSaveError(errorMessage(err, '保存できませんでした。もう一度お試しください。'));
      setWishSaveState('error');
    }
  };

  return (
    <div className="hc-view hc-career">
      <CareerCompanion variant="page" userKey={userKey} profile={shellProfile} profileLoaded={profileLoaded} />

      <h2 className="hc-career-studio">条件を細かく決めて、くわしく比べる</h2>
      <p className="hc-lead">今の月給や年間休日、下がってもよい金額まで入れて、求人をじっくり並べられます。入力は任意です。</p>

      {base.status === 'error' && !base.data && <InlineError message={base.error} onRetry={base.reload} />}
      {base.status === 'loading' && !base.data && <SkeletonList rows={2} />}

      {base.data && (
        <>
          <section className="hc-section is-first" aria-labelledby="career-input-heading">
            <div className="hc-section-head"><h2 id="career-input-heading">あなたの条件</h2></div>
            <div className="hc-career-form">
              <NumberField label="今の月給（額面）" unit="万円" hint="例：23" value={fields.salary} onChange={(salary) => edit({ salary })} />
              <NumberField label="今の年間休日" unit="日" hint="例：110" value={fields.holidays} onChange={(holidays) => edit({ holidays })} />
              <NumberField label="下がってもよい月給" unit="万円まで" hint="例：1" value={fields.drop} onChange={(drop) => edit({ drop })} />
              <NumberField label="希望の最低月給" unit="万円" hint="例：22" value={fields.wishSalary} onChange={(wishSalary) => edit({ wishSalary })} />
              <NumberField label="希望の年間休日" unit="日以上" hint="例：120" value={fields.wishHolidays} onChange={(wishHolidays) => edit({ wishHolidays })} />
              <label className="hc-field">
                <span>地域</span>
                <select value={area.prefecture} onChange={(e) => setArea({ ...area, prefecture: e.target.value })}>
                  <option value="">公開中の求人すべて</option>
                  {prefectureOptions.map(([prefecture, count]) => <option key={prefecture} value={prefecture}>{prefecture}（{count}件）</option>)}
                </select>
              </label>
              <label className="hc-field">
                <span>雇用形態</span>
                <select value={area.employmentType} onChange={(e) => setArea({ ...area, employmentType: e.target.value })}>
                  <option value="">指定なし</option>
                  {(facets?.employment_types ?? []).map((type) => <option key={type} value={type}>{type}</option>)}
                </select>
              </label>
            </div>
            <SaveConditions
              availability={base.data.conditions.kind}
              hasSaved={base.data.conditions.kind === 'ready' && base.data.conditions.data !== null}
              current={{
                current_monthly_salary: input.salary, current_annual_holidays: input.holidays, tolerable_salary_drop: input.drop,
                desired_annual_holidays: input.wishHolidays, scenario, salary_weight: salaryWeight,
              }}
              onChanged={(next) => base.setData({ ...base.data!, conditions: { kind: 'ready', data: next } })}
              onCleared={() => { setFields({ ...emptyFields, wishSalary: fields.wishSalary }); setScenario('keep-income'); setSalaryWeight(50); base.setData({ ...base.data!, conditions: { kind: 'ready', data: null } }); }}
            />
          </section>

          <section className="hc-section" aria-labelledby="career-market-heading">
            <div className="hc-section-head"><h2 id="career-market-heading">相場と比べる</h2></div>
            {market.status === 'error' && !market.data && <InlineError message={market.error} onRetry={market.reload} />}
            {market.status === 'loading' && !market.data && hydrated && <SkeletonList rows={2} />}
            {market.data?.kind === 'unavailable' && (
              <EmptyState title="求人の相場は準備中です" body="公開中の求人を集計する機能を準備しています。公開されるまで、数値は表示しません。" />
            )}
            {marketData && <PostedSalary market={marketData} you={input.salary} wish={input.wishSalary}
              onWishChange={(wishSalary) => edit({ wishSalary })} onSaveWish={saveWishSalary}
              wishSaveState={wishSaveState} wishSaveError={wishSaveError} loading={market.status === 'loading'} />}
            <OfficialWages state={official.data} failed={official.status === 'error' ? official.error : null} onRetry={official.reload}
              prefecture={area.prefecture} experienceYears={base.data.profile?.years_of_experience ?? null} you={input.salary} />
          </section>

          {marketData?.monthly_lower_bound && (
            <section className="hc-section" aria-labelledby="career-saved-salary-heading">
              <div className="hc-section-head"><h2 id="career-saved-salary-heading">気になる園のお給料</h2></div>
              <SavedSalaryBars medianYen={marketData.monthly_lower_bound.median}
                where={[marketData.scope.prefecture ?? '公開中の求人すべて', marketData.scope.employment_type].filter(Boolean).join('・')} />
            </section>
          )}

          <section className="hc-section" aria-labelledby="career-scenario-heading">
            <div className="hc-section-head"><h2 id="career-scenario-heading">どう働きたいか</h2></div>
            <div className="hc-career-tabs" role="group" aria-label="比較の考え方">
              {(Object.keys(scenarioCopy) as ScenarioId[]).map((id) => (
                <button key={id} type="button" className={`hc-chip ${scenario === id ? 'is-active' : ''}`} aria-pressed={scenario === id} onClick={() => setScenario(id)}>
                  {scenarioCopy[id].label}
                </button>
              ))}
            </div>
            <p className="hc-note">{scenarioCopy[scenario].lead}</p>
            {scenario === 'balance' && (
              <label className="hc-field hc-career-weight">
                <span>優先したいのは</span>
                <input type="range" min={0} max={100} step={10} value={salaryWeight} onChange={(e) => setSalaryWeight(Number(e.target.value))}
                  aria-valuetext={salaryWeight === 50 ? '給与と休日を同じくらい' : salaryWeight > 50 ? '給与を優先' : '休日を優先'} />
                <small aria-hidden="true"><span>休日を優先</span><span>給与を優先</span></small>
              </label>
            )}
            <ScenarioResult state={scenarioState} scenario={scenario} salaryLine={salaryLine} />
            <p className="hc-note">
              募集給与の幅に希望額が入っていても、採用時の給与を保証するものではありません。年間休日は、求人票に日数が確認できたものだけを使い、推測で補っていません。
            </p>
          </section>
        </>
      )}
    </div>
  );
}

/* ------------------------------- 求人票の募集給与 ------------------------------ */

function PostedSalary({ market, you, wish, onWishChange, onSaveWish, wishSaveState, wishSaveError, loading }: {
  market: SalaryMarket;
  you: number | null;
  wish: number | null;
  onWishChange: (manYen: string) => void;
  onSaveWish: (yen: number) => Promise<void>;
  wishSaveState: 'idle' | 'working' | 'saved' | 'error';
  wishSaveError: string | null;
  loading: boolean;
}) {
  const stats = market.monthly_lower_bound;
  const { population } = market;
  const prefecture = market.scope.prefecture;
  const coverage = market.facets.coverage;
  const diff = differenceFromMedian(you, stats?.median ?? null);
  const wishDiff = wish !== null ? differenceFromMedian(wish, stats?.median ?? null) : null;
  const asOf = new Intl.DateTimeFormat('ja-JP', { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(market.as_of));
  const where = [prefecture ?? '公開中の求人すべて', market.scope.employment_type].filter(Boolean).join('・');

  return (
    <div className="hc-career-block" aria-busy={loading}>
      <h3><span className="hc-source-pill is-posted">求人票</span>{where}の募集給与</h3>
      <p className="hc-career-coverage" role="note">
        現在公開中の求人は{coverage.length}都道府県分（{coverage.map((row) => `${row.prefecture} ${row.count}件`).join('、')}）です。
        全国や、ほかの地域の相場ではありません。
      </p>
      {population.scope_count === 0 ? (
        <EmptyState title="この条件で公開中の求人はありません" body="地域や雇用形態を変えると、掲載のある条件が見つかります。" />
      ) : stats ? (
        <>
          <dl className="hc-career-figures">
            <div><dt>中央値</dt><dd>{formatMan(stats.median)}</dd></div>
            <div><dt>対象</dt><dd>{stats.count}件</dd></div>
            <div><dt>中央の50%</dt><dd>{formatMan(stats.q1)}〜{formatMan(stats.q3)}</dd></div>
          </dl>
          <SalaryDistributionChart stats={stats} you={you} wish={wish} />
          {you !== null && diff !== null && (
            <p className="hc-career-position" role="status">
              <span className="hc-source-pill is-own">あなた</span>
              月給 {formatMan(you)} は、求人票の中央値より {formatMan(Math.abs(diff))} {diff === 0 ? 'と同じです' : diff > 0 ? '高い金額です' : '低い金額です'}。
              <small>求人票の数字との違いで、あなたの価値や能力を示すものではありません。</small>
            </p>
          )}
          <HopeSlider stats={stats} wish={wish} wishDiff={wishDiff} onWishChange={onWishChange}
            onSaveWish={onSaveWish} wishSaveState={wishSaveState} wishSaveError={wishSaveError} />
        </>
      ) : (
        <EmptyState
          title="参考件数が足りません"
          body={`月給で掲載されている求人が${population.monthly_count}件のため、相場は表示しません（${minimumSampleSize}件以上で表示します）。地域や雇用形態を広げてみてください。`}
        />
      )}
      <p className="hc-note hc-career-source">
        出典：Hoiku Colorに公開中の求人の月給の下限（{asOf}時点）。{population.scope_count}件のうち、月給の求人は{population.monthly_count}件で、
        時給などの{population.not_monthly_count}件は含みません。
        {market.scope.occupation === 'hoikushi' && '職種は求人タイトルから分類した「保育士」の求人です（保育士と他の職種を併記した求人を含み、看護師・調理員などだけの求人は含みません）。'}
        {market.scope.occupation !== 'hoikushi' && population.occupation_verified_count === 0 && '職種の区別はまだできておらず、保育士以外（看護師・調理員など）の募集も含みます。'}
      </p>
    </div>
  );
}

/**
 * Distribution of posted monthly pay, drawn only from the server aggregate:
 * histogram bins, median, first/third quartiles. The person's own pay and their
 * desired minimum are markers on the same yen scale; nothing is estimated.
 */
function SalaryDistributionChart({ stats, you, wish }: {
  stats: NonNullable<SalaryMarket['monthly_lower_bound']>;
  you: number | null;
  wish: number | null;
}) {
  const bars = useMemo(() => withYourPosition(stats.histogram, you), [stats, you]);
  const maxCount = Math.max(1, ...bars.map((bar) => bar.count));
  const lo = Math.min(...bars.map((bar) => bar.from));
  const hi = Math.max(...bars.map((bar) => bar.to));
  const width = 640, height = 272, padLeft = 8, padRight = 8, padTop = 46, padBottom = 30;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;
  const x = (yen: number) => padLeft + ((yen - lo) / (hi - lo)) * innerW;
  const clampX = (yen: number) => Math.min(Math.max(x(yen), padLeft), width - padRight);
  const ticks: number[] = [];
  for (let v = Math.ceil(lo / 40000) * 40000; v <= hi; v += 40000) ticks.push(v);
  if (!bars.length) return null;
  return (
    <figure className="hc-dist-chart" role="img"
      aria-label={`募集月給の分布。中央値 ${formatMan(stats.median)}、真ん中の半分の求人は ${formatMan(stats.q1)}から${formatMan(stats.q3)}。対象 ${stats.count}件。`}>
      <svg viewBox={`0 0 ${width} ${height}`} width="100%">
        <rect x={x(stats.q1)} y={padTop} width={x(stats.q3) - x(stats.q1)} height={innerH} fill="#fff0f3" rx="8" />
        {bars.map((bar) => {
          const h = (bar.count / maxCount) * innerH;
          const inBand = bar.to > stats.q1 && bar.from < stats.q3;
          return (
            <rect key={bar.from} x={x(bar.from) + 2} y={padTop + innerH - h}
              width={Math.max(0, x(bar.to) - x(bar.from) - 4)} height={h} rx="4"
              fill={inBand ? '#fb7185' : '#f3cdd4'} />
          );
        })}
        <line x1={x(stats.median)} y1={padTop} x2={x(stats.median)} y2={padTop + innerH} stroke="#1e2a3b" strokeWidth="2.5" />
        <text x={Math.max(x(stats.median) - 8, 8)} y={padTop - 12} textAnchor="end" fontSize="15" fontWeight="700" fill="#1e2a3b">中央値 {formatMan(stats.median)}</text>
        {you !== null && (
          <g>
            <line x1={clampX(you)} y1={padTop - 6} x2={clampX(you)} y2={padTop + innerH} stroke="#c8173a" strokeWidth="3" strokeDasharray="1 6" strokeLinecap="round" />
            <circle cx={clampX(you)} cy={padTop - 10} r="6" fill="#c8173a" />
            <text x={Math.min(clampX(you) + 10, width - 120)} y={padTop - 26} fontSize="15" fontWeight="800" fill="#c8173a">あなた {formatMan(you)}</text>
          </g>
        )}
        {wish !== null && wish !== you && (
          <g>
            <line x1={clampX(wish)} y1={padTop - 6} x2={clampX(wish)} y2={padTop + innerH} stroke="#1f7a5c" strokeWidth="3" strokeDasharray="1 6" strokeLinecap="round" />
            <circle cx={clampX(wish)} cy={padTop - 10} r="6" fill="#1f7a5c" />
            <text x={Math.min(clampX(wish) + 10, width - 150)} y={padTop - 26} fontSize="15" fontWeight="800" fill="#1f7a5c">希望 {formatMan(wish)}</text>
          </g>
        )}
        {ticks.map((v) => (
          <text key={v} x={x(v)} y={height - 8} textAnchor="middle" fontSize="14" fontWeight="700" fill="#5f6977">{formatMan(v)}</text>
        ))}
      </svg>
      <figcaption className="hc-dist-legend">
        <span><i className="hc-dist-swatch-band" />真ん中の半分の求人が入る範囲</span>
        <span><i className="hc-dist-swatch-median" />中央値</span>
        {you !== null && <span><i className="hc-dist-swatch-you" />あなた</span>}
        {wish !== null && <span><i className="hc-dist-swatch-wish" />希望の最低月給</span>}
      </figcaption>
    </figure>
  );
}

/** The same 希望の最低月給 field as the form above, moved with a slider. Saving stores it as the matching preference. */
function HopeSlider({ stats, wish, wishDiff, onWishChange, onSaveWish, wishSaveState, wishSaveError }: {
  stats: NonNullable<SalaryMarket['monthly_lower_bound']>;
  wish: number | null;
  wishDiff: number | null;
  onWishChange: (manYen: string) => void;
  onSaveWish: (yen: number) => Promise<void>;
  wishSaveState: 'idle' | 'working' | 'saved' | 'error';
  wishSaveError: string | null;
}) {
  const minMan = Math.floor(stats.min / 10000 * 2) / 2;
  const maxMan = Math.ceil(stats.max / 10000 * 2) / 2;
  const sliderMan = wish !== null ? wish / 10000 : Math.round(stats.median / 10000 * 2) / 2;
  return (
    <div className="hc-hope">
      <h4>希望の最低月給を動かしてみる</h4>
      <p className="hc-hope-value">
        {wish !== null ? formatMan(wish) : formatMan(stats.median)}
        <small>{wish !== null ? 'が希望の最低月給です' : '中央値の位置・まだ設定していません'}</small>
      </p>
      {maxMan > minMan && (
        <>
          <input type="range" min={minMan} max={maxMan} step={0.5} value={sliderMan}
            onChange={(e) => onWishChange(e.target.value)} aria-label="希望の最低月給（万円）" />
          <div className="hc-hope-labels"><span>{minMan}万円</span><span>{maxMan}万円</span></div>
        </>
      )}
      {wish !== null && wishDiff !== null && (
        <p className="hc-career-position" role="status">
          希望の最低月給 {formatMan(wish)} は、求人票の中央値より {wishDiff === 0 ? '同じです。' : `${formatMan(Math.abs(wishDiff))} ${wishDiff > 0 ? '高い金額です。' : '低い金額です。'}`}
          <small>この金額は希望の条件で、採用時の給与を保証するものではありません。</small>
        </p>
      )}
      <button type="button" className="primary-button" disabled={wish === null || wishSaveState === 'working'}
        onClick={() => { if (wish !== null) void onSaveWish(wish); }}>
        {wishSaveState === 'working' ? '保存中…' : 'この希望で保存する'}
      </button>
      {wishSaveState === 'saved' && <p className="form-success" role="status">希望の最低月給を保存しました。マッチ度の計算とおすすめ順に使われます。</p>}
      {wishSaveState === 'error' && wishSaveError && <p className="form-error" role="alert">{wishSaveError}</p>}
      <p className="hc-note">保存すると、マッチ度の計算とおすすめ順に使われます。上の「あなたの条件」の入力欄と同じ金額です。</p>
    </div>
  );
}

/** Saved jobs' posted monthly ranges against the same posted-pay median. Monthly only:
 * hourly and annual postings cannot be placed on a monthly scale without inventing a conversion. */
function SavedSalaryBars({ medianYen, where }: { medianYen: number; where: string }) {
  const saved = useResource('career-saved-jobs', listSavedJobsWithStatus, '気になる求人を読み込めませんでした。');
  if (saved.status === 'error' && !saved.data) return <InlineError message={saved.error} onRetry={saved.reload} />;
  if (saved.status === 'loading' && !saved.data) return <SkeletonList rows={2} />;
  const all = saved.data ?? [];
  const jobs = all.filter((job) => job.salary_type === 'monthly' && typeof job.salary_min === 'number' && job.salary_min > 0);
  if (!jobs.length) {
    return <p className="hc-note">気になる園を保存すると、ここに月給を並べて比べられます。<a className="hc-link-button" href="/jobs">求人を探す</a></p>;
  }
  const sorted = [...jobs].sort((p, q) => (q.salary_min ?? 0) - (p.salary_min ?? 0));
  const lo = Math.min(medianYen, ...sorted.map((job) => job.salary_min ?? medianYen));
  const hi = Math.max(medianYen, ...sorted.map((job) => job.salary_max ?? job.salary_min ?? medianYen));
  const span = Math.max(1, hi - lo);
  const pct = (yen: number) => ((yen - lo) / span) * 100;
  const medianPct = Math.min(88, Math.max(12, pct(medianYen)));
  return (
    <div className="hc-saved-salary">
      <div className="hc-saved-salary-rows">
        <span className="hc-saved-salary-median-label" style={{ left: `${medianPct}%` }}>中央値 {formatMan(medianYen)}</span>
        <span className="hc-saved-salary-median" style={{ left: `${pct(medianYen)}%` }} aria-hidden="true" />
        {sorted.map((job) => {
          const min = job.salary_min ?? 0;
          const max = job.salary_max ?? min;
          return (
            <div className="hc-saved-salary-row" key={job.id}>
              <div className="hc-saved-salary-head">
                <a href={`/jobs?job_id=${encodeURIComponent(job.id)}`}>{job.facility_name}</a>
                <span>月給 {formatMan(min)}{max > min ? `〜${formatMan(max)}` : '〜'}</span>
              </div>
              <div className="hc-saved-salary-bar" role="img" aria-label={`${job.facility_name} 月給 ${formatMan(min)}${max > min ? `から${formatMan(max)}` : 'から'}`}>
                <i style={{ left: `${pct(min)}%`, width: `${Math.max(2, pct(max) - pct(min))}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <p className="hc-note">
        縦線は{where}の求人票の中央値 {formatMan(medianYen)}。バーの幅は募集月給の幅です。
        {all.length > jobs.length && `月給で書かれていない${all.length - jobs.length}件は並べていません。`}
      </p>
    </div>
  );
}

/* ------------------------------ 公的統計の給与実績 ----------------------------- */

function OfficialWages({ state, failed, onRetry, prefecture, experienceYears, you }: {
  state: Maybe<OfficialWageStats | null> | null;
  failed: string | null;
  onRetry: () => void;
  prefecture: string;
  experienceYears: number | null;
  you: number | null;
}) {
  const stats = state?.kind === 'ready' ? state.data : null;
  const mine = stats && experienceYears !== null
    ? stats.national_by_experience.find((row) => experienceYears >= row.experience_min_years && (row.experience_max_years === null || experienceYears <= row.experience_max_years))
    : null;
  return (
    <div className="hc-career-block">
      <h3><span className="hc-source-pill is-official">公的統計</span>給与実績</h3>
      {failed && !state && <InlineError message={failed} onRetry={onRetry} />}
      {state?.kind === 'unavailable' || (state?.kind === 'ready' && !stats) ? (
        <p className="hc-note">賃金構造基本統計調査（厚生労働省）による保育士の給与実績は、データを準備中です。求人票の募集給与とは別の指標として、準備ができ次第こちらに表示します。</p>
      ) : null}
      {stats && (
        <>
          <p className="hc-note">{stats.reference_year}年 {stats.source}・{stats.occupation}・月額（所定内給与）。地域別と経験年数別は別々の集計で、組み合わせていません。</p>
          {stats.national_by_experience.length > 0 && (
            <>
              <h4>全国・経験年数別</h4>
              <ul className="hc-career-official">
                {stats.national_by_experience.map((row) => (
                  <li key={row.experience_label} className={row === mine ? 'is-mine' : undefined}>
                    <span>{row.experience_label}</span>
                    <strong>{row.monthly_scheduled_cash_yen === null ? '公表なし' : formatMan(row.monthly_scheduled_cash_yen)}</strong>
                    {row === mine && <b>あなたの経験年数</b>}
                  </li>
                ))}
              </ul>
            </>
          )}
          {stats.prefecture_all_experience && (
            <>
              <h4>{stats.prefecture_all_experience.prefecture || prefecture}・経験年数を区別しない</h4>
              <p className="hc-career-official-one">
                <strong>{stats.prefecture_all_experience.monthly_scheduled_cash_yen === null ? '公表なし' : formatMan(stats.prefecture_all_experience.monthly_scheduled_cash_yen)}</strong>
              </p>
            </>
          )}
          {you !== null && mine?.monthly_scheduled_cash_yen != null && (
            <p className="hc-career-position" role="status">
              <span className="hc-source-pill is-own">あなた</span>
              月給 {formatMan(you)} と、全国・経験年数別の統計（{mine.experience_label}）{formatMan(mine.monthly_scheduled_cash_yen)} との違いは {formatMan(Math.abs(you - mine.monthly_scheduled_cash_yen))} です。
              <small>統計は所定内給与（賞与を含まない月額）で、額面月給とは定義が少し異なります。</small>
            </p>
          )}
          {stats.source_url && <p className="hc-note"><a href={stats.source_url} target="_blank" rel="noreferrer">出典を開く</a></p>}
        </>
      )}
    </div>
  );
}

/* ---------------------------------- シナリオ ---------------------------------- */

type ScenarioQuery = Parameters<typeof getScenarioJobs>[0];
type ScenarioState = { status: 'idle' } | { status: 'loading' } | { status: 'error'; message: string } | { status: 'unavailable' } | { status: 'ready'; response: ScenarioResponse };

function useScenario(enabled: boolean, query: ScenarioQuery): ScenarioState {
  const [state, setState] = useState<ScenarioState>({ status: 'idle' });
  const key = JSON.stringify(query);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    setState((current) => (current.status === 'ready' ? current : { status: 'loading' }));
    const timer = window.setTimeout(() => {
      getScenarioJobs(JSON.parse(key) as ScenarioQuery)
        .then((response) => { if (active) setState({ status: 'ready', response }); })
        .catch((error) => {
          if (!active) return;
          setState(error instanceof CareerApiUnavailableError ? { status: 'unavailable' } : { status: 'error', message: errorMessage(error, '求人を並べられませんでした。') });
        });
    }, 350);
    return () => { active = false; window.clearTimeout(timer); };
  }, [enabled, key]);
  return state;
}

function ScenarioResult({ state, scenario, salaryLine }: { state: ScenarioState; scenario: ScenarioId; salaryLine: number | null }) {
  if (state.status === 'idle' || state.status === 'loading') return <SkeletonList rows={2} />;
  if (state.status === 'unavailable') return <EmptyState title="求人の比較は準備中です" body="公開中の求人を条件で並べる機能を準備しています。" />;
  if (state.status === 'error') return <InlineError message={state.message} />;
  const { response } = state;
  if (!response.ready) {
    return response.missing === 'salary_line'
      ? <EmptyState title="入力すると表示されます" body={scenario === 'more-holidays' ? '今の月給を入力してください。' : '今の月給か、希望の最低月給を入力してください。'} />
      : <EmptyState title="年間休日が確認できた求人が、まだ足りません" body={`年間休日の日数が求人票に書かれている求人が少ないため、この並べ方は表示しません。${response.unknown_holidays ? `（確認できない求人 ${response.unknown_holidays}件）` : ''}`} />;
  }
  return (
    <>
      <p className="hc-career-count" aria-live="polite">
        <strong>{response.total}件</strong>
        {salaryLine !== null && scenario !== 'balance' && <span>月給の目安ライン {formatMan(salaryLine)}</span>}
        {response.unknown_holidays > 0 && <span>年間休日が確認できない{response.unknown_holidays}件は、休日の順位に入れていません</span>}
      </p>
      {response.jobs.length === 0 && <EmptyState title="条件に合う求人は見つかりませんでした" body="下がってもよい月給や希望の休日、地域を少しゆるめると見つかることがあります。" />}
      <ul className="hc-career-jobs">
        {response.jobs.map((job) => (
          <li key={job.id}>
            <a href={`/jobs?job_id=${encodeURIComponent(job.id)}`} onClick={() => track('hc_career_job_opened')}>
              <strong>{job.facility_name ?? '園'}</strong>
              <span>{job.title}</span>
              <span className="hc-career-job-facts">
                <b>月給 {formatMan(job.salary_min)}{job.salary_max > job.salary_min ? `〜${formatMan(job.salary_max)}` : ''}</b>
                {job.annual_holidays_days !== null && <b>年間休日 {job.annual_holidays_days}日{job.annual_holidays_basis === 'minimum' ? '以上' : ''}</b>}
                {job.reach === 'upper-bound-only' && <em>上限なら届く幅</em>}
              </span>
            </a>
          </li>
        ))}
      </ul>
      {response.total > response.jobs.length && <p className="hc-note">ほかに{response.total - response.jobs.length}件あります。気になる条件が決まったら「求人を探す」で絞り込めます。</p>}
    </>
  );
}

/* ------------------------------------ 保存 ----------------------------------- */

function SaveConditions({ availability, hasSaved, current, onChanged, onCleared }: {
  availability: 'ready' | 'unavailable' | 'failed';
  hasSaved: boolean;
  current: CareerConditions;
  onChanged: (saved: CareerConditions) => void;
  onCleared: () => void;
}) {
  const [status, setStatus] = useState<'idle' | 'working' | 'saved' | 'deleted' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  if (availability === 'unavailable') return <p className="hc-note hc-career-privacy">入力した内容はこの画面を閉じると消えます。条件の保存は準備中です。</p>;
  if (availability === 'failed') return <p className="hc-note hc-career-privacy" role="status">保存した条件を読み込めませんでした。入力した内容はこの画面を閉じると消えます。</p>;

  const run = async (action: () => Promise<void>, done: 'saved' | 'deleted') => {
    setStatus('working'); setError(null);
    try { await action(); setStatus(done); } catch (err) { setError(errorMessage(err, '保存できませんでした。もう一度お試しください。')); setStatus('error'); }
  };
  return (
    <div className="hc-career-save">
      <p className="hc-note hc-career-privacy">保存すると、あなただけが見られる形でこのアカウントに残り、次に開いたときに入力済みで表示されます。保存しなければ、この画面を閉じると消えます。</p>
      <div className="hc-card-actions">
        <button type="button" className="primary-button" disabled={status === 'working'}
          onClick={() => run(async () => { onChanged(await saveCareerConditions(current)); track('hc_career_saved'); }, 'saved')}>
          {status === 'working' ? '保存中…' : 'この条件を保存する'}
        </button>
        {hasSaved && (
          <button type="button" className="secondary-button" disabled={status === 'working'}
            onClick={() => { if (window.confirm('保存した条件を削除しますか？')) void run(async () => { await deleteCareerConditions(); onCleared(); }, 'deleted'); }}>
            保存した条件を削除
          </button>
        )}
      </div>
      {status === 'saved' && <p className="form-success" role="status">保存しました</p>}
      {status === 'deleted' && <p className="form-success" role="status">保存した条件を削除しました</p>}
      {status === 'error' && error && <p className="form-error" role="alert">{error}</p>}
    </div>
  );
}

function NumberField({ label, unit, hint, value, onChange }: { label: string; unit: string; hint: string; value: string; onChange: (value: string) => void }) {
  return (
    <label className="hc-field">
      <span>{label}</span>
      <span className="hc-career-input">
        <input type="number" inputMode="decimal" min="0" step="any" value={value} placeholder={hint} onChange={(e) => onChange(e.target.value)} />
        <em>{unit}</em>
      </span>
    </label>
  );
}
