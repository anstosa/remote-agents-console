import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { restoreCoverFocus } from '../fullscreen-loader.js';
import { alias, datePreset, formatValue, hasKey, isAnalyticsScope, isDetails, isSummary, kinds, metrics, query, tools, utcDate, validDateRange, type AnalyticsTarget, type AnalyticsValue, type DateRange, type Details, type Filters, type Group, type Metric, type Scope, type Sort, type Summary } from './contracts.js';
import './analytics.css';

const groups = { global: 'Overview', worktree: 'Worktrees', agent: 'Agents' } as const;
const groupKeys = ['global', 'worktree', 'agent'] as const;
const initialSort: Sort = { key: 'prompts', direction: 'desc' };
const headline = ['prompts', 'activeConversations', 'workingMs', 'commits', 'tools', 'firstResponseMs', 'turnDurationMs', 'humanResponseMs', 'followUpMs'] as const;
const comparison = ['prompts', 'activeConversations', 'workingMs', 'tools', 'commits', 'humanResponseMs', 'firstResponseMs'] as const;
const trendMetrics = ['prompts', 'workingMs', 'tools', 'commits', 'firstResponseMs', 'humanResponseMs', 'followUpMs'] as const;
const metricKeys = Object.keys(metrics) as Metric[];
const reasons: Record<string, string> = {
  'collection-start': 'Part of this window is before collection began.',
  'coverage-gap': 'Some activity in this window was not observed.',
  'timing-unavailable': 'Some durations could not be measured.',
  'pending-state-unavailable': 'Some pending items could no longer be tracked reliably.',
  'detail-unavailable': 'Detailed observations are no longer available for this window.',
  disabled: 'Analytics collection is disabled.',
  startup: 'The collector has not finished starting.',
  unclean: 'A previous collection session ended without a clean shutdown.',
  capacity: 'The collector reached a capacity limit.',
  write: 'The collector could not write some observations.',
  source: 'A source could not qualify some observations.',
  inventory: 'The worktree inventory was not current.',
  missed: 'Some worktree observations missed their scheduled deadline.',
  poll: 'Some worktrees could not be observed.',
  retired: 'A worktree was removed from discovery.',
  incarnation: 'Worktree continuity could not be established.',
  enumeration: 'Git changes could not be observed completely.',
};

type AnalyticsRequest = (url: string, init?: RequestInit) => Promise<Response>;
type Result<T> = { key: string; data?: T; error?: 'unavailable' | 'request' };

// fetch a bounded authenticated read and discard superseded results
function useRead<T>(url: string | undefined, revision: number, request: AnalyticsRequest, onUnauthorized: () => void, accepts: (value: unknown) => value is T, hasCursor: boolean, onStale: () => void) {
  const key = url === undefined ? undefined : JSON.stringify([url, revision]);
  const [result, setResult] = useState<Result<T>>();
  useEffect(() => {
    // closed or invalid views own no requests
    if (url === undefined || key === undefined) return;
    const controller = new AbortController();
    // keep errors local to analytics and do not cache responses
    const load = async () => {
      try {
        const response = await request(url, { cache: 'no-store', signal: controller.signal });
        // an obsolete request cannot close the active session
        if (controller.signal.aborted) return;
        // return unauthorized responses to the app's authenticated session owner
        if (response.status === 401) { onUnauthorized(); return; }
        // restart at the first page when the server no longer owns a cursor
        if (hasCursor && (response.status === 400 || response.status === 409)) { onStale(); return; }
        // keep collector outages distinct from an empty result
        if (!response.ok) {
          setResult({ key, error: response.status === 503 ? 'unavailable' : 'request' });
          return;
        }
        const data: unknown = await response.json();
        // ignore bodies completed after newer filters took ownership
        if (!controller.signal.aborted) setResult(accepts(data) ? { key, data } : { key, error: 'request' });
      } catch {
        // aborted requests do not change current error state
        if (!controller.signal.aborted) setResult({ key, error: 'request' });
      }
    };
    void load();
    // cancel only this exact request
    return () => controller.abort();
  }, [accepts, hasCursor, key, onStale, onUnauthorized, request, url]);
  return key !== undefined && result?.key === key ? result : undefined;
}

// label timing distributions and incomplete measurements inline
function MetricReadout({ metric, measurement, compact = false }: { metric: Metric; measurement?: AnalyticsValue; compact?: boolean }) {
  const available = measurement?.quality !== 'unavailable' && measurement?.value != null;
  const showPercentiles = available && measurement.p50 !== undefined && measurement.p90 !== undefined;
  const pending = metric === 'pendingPrompts' || metric === 'pendingQuestions';
  return <span className="analytics-reading">
    <strong>{showPercentiles && measurement.approximate ? '≈ ' : ''}{formatValue(metric, available ? measurement.p50 ?? measurement.value : null)}</strong>
    {showPercentiles && <small>Median · p90 {measurement.approximate ? '≈ ' : ''}{formatValue(metric, measurement.p90)}</small>}
    {available && (showPercentiles || !compact || measurement.quality === 'partial') && <small>{measurement.quality === 'partial' && 'Partial · '}{pending ? 'At last refresh' : `${measurement.samples.toLocaleString()} ${measurement.samples === 1 ? 'sample' : 'samples'}`}</small>}
  </span>;
}

// explain known coverage reasons without rendering unchecked server strings
function Coverage({ status, codes }: { status: Summary['status']; codes: string[] }) {
  const messages = [...new Set(codes.flatMap(code => hasKey(reasons, code) ? [reasons[code]!] : []))];
  return <div className={`analytics-coverage analytics-${status}`} role="status">
    <strong>{status === 'ready' ? 'RAC-observed data' : status === 'partial' ? 'Partial coverage' : 'Analytics unavailable'}</strong>
    {messages.length > 0 ? <span>{messages.join(' ')}</span> : status === 'partial' ? <span>Some sources or intervals are not covered.</span> : null}
  </div>;
}

// show daily observations without interpolating missing dates
function DailyTrend({ days }: { days: Summary['days'] }) {
  const [metric, setMetric] = useState<Metric>('prompts');
  const timing = metric === 'firstResponseMs' || metric === 'humanResponseMs' || metric === 'followUpMs';
  const plotted = days.filter(day => timing ? day.metrics[metric]?.p50 !== undefined : day.metrics[metric]?.value != null);
  // chart median latency rather than averaging duration samples
  const magnitude = (value?: AnalyticsValue) => timing ? value?.p50 ?? 0 : value?.value ?? 0;
  const max = Math.max(1, ...plotted.map(day => magnitude(day.metrics[metric])));
  return <section className="analytics-trend" aria-labelledby="analytics-trend-heading">
    <div className="analytics-section-heading"><div><h3 id="analytics-trend-heading">Daily activity</h3><p>Days with observations · UTC{timing && ' · Median latency'}</p></div>
      <label>Trend metric<select value={metric} onChange={event => setMetric(event.target.value as Metric)}>{trendMetrics.map(key => <option key={key} value={key}>{metrics[key]}</option>)}</select></label>
    </div>
    {plotted.length === 0 ? <p className="analytics-empty">No daily measurements for this metric.</p> : <div className="analytics-scroll" role="region" aria-label="Daily activity chart" tabIndex={0}>
      <ul className="analytics-bars" aria-label={`${metrics[metric]} by UTC date`}>
        {plotted.map(({ day, metrics: values }) => {
          const measurement = values[metric]!;
          const displayed = magnitude(measurement);
          const caption = `${timing && measurement.approximate ? '≈ ' : ''}${formatValue(metric, displayed)}`;
          const percentage = Math.max(0, Math.min(100, displayed / max * 100));
          return <li key={day} title={`${day}: ${caption}${measurement.quality === 'partial' ? ' (partial)' : ''}`}>
            <span className="analytics-bar-label">{caption}{measurement.quality === 'partial' ? ' *' : ''}</span>
            <span className="analytics-bar-track" aria-hidden="true"><span className="analytics-bar" style={{ height: `${percentage}%` }} /></span>
            <time dateTime={day}>{day.slice(5)}</time>
          </li>;
        })}
      </ul>
    </div>}
  </section>;
}

// preserve selected scope even when it has no retained observations
function ScopeFilter({ kind, value, options, onChange }: { kind: Scope['kind']; value: string; options: Summary['scopes']['worktrees']; onChange: (value: string) => void }) {
  const available = options.filter(option => isAnalyticsScope(option.id));
  return <label>{kind === 'worktree' ? 'Worktree' : 'Agent'}<select value={value} onChange={event => onChange(event.target.value)}>
    <option value="">All {kind === 'worktree' ? 'worktrees' : 'agents'}</option>
    {value !== '' && !available.some(option => option.id === value) && <option value={value}>{alias(kind, value)}</option>}
    {available.map(option => <option value={option.id} key={option.id}>{alias(kind, option.id)}</option>)}
  </select></label>;
}

// advance or rewind only the current bounded query
function Pagination({ previous, next, onPrevious, onNext }: { previous: boolean; next?: string; onPrevious: () => void; onNext: (cursor: string) => void }) {
  return previous || next !== undefined ? <div className="analytics-pagination">
    <button type="button" className="outline-button" disabled={!previous} onClick={onPrevious}>Previous page</button>
    <button type="button" className="outline-button" disabled={next === undefined} onClick={() => { /* advance with a valid cursor */ if (next !== undefined) onNext(next); }}>Next page</button>
  </div> : null;
}

// compare a page sorted by the complete server-side cohort
function Comparison({ summary, group, sort, onSort, onSelect }: { summary: Summary; group: Scope['kind']; sort: Sort; onSort: (value: Sort) => void; onSelect: (id: string) => void }) {
  return <section className="analytics-comparison" aria-labelledby="analytics-comparison-heading">
    <h3 id="analytics-comparison-heading">{groups[group]}</h3>
    <p>{group === 'worktree' ? 'Commit and conversation counts can appear in more than one worktree.' : 'Observed commits are not attributed to agents.'}</p>
    {summary.rows.length === 0 ? <p className="analytics-empty">No retained observations for this selection.</p> : <div className="analytics-scroll" role="region" aria-label={`${groups[group]} comparison table`} tabIndex={0}>
      <table><thead><tr><th scope="col">{group === 'worktree' ? 'Worktree' : 'Agent'}</th>
        {comparison.map(key => <th scope="col" key={key} aria-sort={sort.key === key ? sort.direction === 'asc' ? 'ascending' : 'descending' : undefined}>
          <button type="button" className="analytics-sort" onClick={() => onSort({ key, direction: sort.key === key && sort.direction === 'desc' ? 'asc' : 'desc' })}>{metrics[key]}{sort.key === key && <span aria-hidden="true">{sort.direction === 'asc' ? ' ↑' : ' ↓'}</span>}</button>
        </th>)}
      </tr></thead><tbody>
        {summary.rows.map(row => <tr key={row.id}>
          <th scope="row">{isAnalyticsScope(row.id) ? <button type="button" className="analytics-row-link" onClick={() => onSelect(row.id)}>{alias(group, row.id)}</button> : alias(group, row.id)}</th>
          {comparison.map(key => <td key={key}><MetricReadout metric={key} measurement={row.metrics[key]} compact /></td>)}
        </tr>)}
      </tbody></table>
    </div>}
  </section>;
}

// display only projected observations and allowlisted labels
function Observations({ details }: { details: Details }) {
  return <>
    <p className="analytics-note">Observations are not additive: overlapping waits, nested tools and shared commits may contribute differently to totals.</p>
    {details.status !== 'ready' && <Coverage status={details.status} codes={details.reasons} />}
    {details.events.length === 0 ? <p className="analytics-empty">No detailed observations for this selection.</p> : <div className="analytics-scroll" role="region" aria-label="Observation details table" tabIndex={0}><table>
      <thead><tr><th scope="col">At (UTC)</th><th scope="col">Observation</th><th scope="col">Value</th><th scope="col">Worktree</th><th scope="col">Agent</th></tr></thead>
      <tbody>{details.events.filter(event => hasKey(metrics, event.metric) && Number.isFinite(event.at)).map(event => <tr key={event.id}>
        <td>{new Date(event.at).toISOString().slice(0, 19).replace('T', ' ')}</td>
        <th scope="row">{metrics[event.metric]}{event.tool !== undefined && hasKey(tools, event.tool) ? ` · ${tools[event.tool]}` : ''}</th>
        <td>{formatValue(event.metric, event.value)}</td>
        <td>{event.worktree === undefined ? '—' : alias('worktree', event.worktree)}</td>
        <td>{event.agent === undefined ? '—' : alias('agent', event.agent)}</td>
      </tr>)}</tbody>
    </table></div>}
  </>;
}

// keep one stats surface mounted over the existing console
export function AnalyticsDialog({ target, request, onUnauthorized, onClose }: { target: AnalyticsTarget; request: AnalyticsRequest; onUnauthorized: () => void; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const tabButtons = useRef<Partial<Record<Group, HTMLButtonElement | null>>>({});
  const [group, setGroup] = useState<Group>(typeof target === 'object' ? target.kind : 'global');
  const [preset, setPreset] = useState('7');
  const [range, setRange] = useState<DateRange>(() => datePreset(7));
  const [filters, setFilters] = useState<Filters>({ worktree: typeof target === 'object' && target.kind === 'worktree' ? target.id : '', agent: typeof target === 'object' && target.kind === 'agent' ? target.id : '', kind: '', tool: '' });
  const [sort, setSort] = useState<Sort>(initialSort);
  const [summaryPages, setSummaryPages] = useState<string[]>([]);
  const [detailPages, setDetailPages] = useState<string[]>([]);
  const [detailOpen, setDetailOpen] = useState(false);
  const [revision, setRevision] = useState(0);
  const [notice, setNotice] = useState('');

  // keep underlying toolbar, inputs and panes mounted but inert
  useLayoutEffect(() => {
    const panel = dialog.current;
    panel?.showModal();
    heading.current?.focus({ preventScroll: true });
    // release the top layer without touching workspace state
    return () => restoreCoverFocus(() => panel?.close());
  }, []);

  // restart stale pages once instead of broadening their scopes
  const staleSummary = useRef(() => { setSummaryPages([]); setNotice('The results changed. Showing the first page.'); }).current;
  // keep workaround scoped to the current drilldown
  const staleDetail = useRef(() => { setDetailPages([]); setNotice('The observations changed. Showing the first page.'); }).current;
  const validRange = validDateRange(range);
  const readable = target !== 'unavailable' && validRange;
  const summaryCursor = summaryPages.at(-1);
  const detailCursor = detailPages.at(-1);
  const summaryUrl = readable ? `/api/analytics/summary?${query(range, group, filters, group === 'global' ? undefined : sort, summaryCursor)}` : undefined;
  const summaryResult = useRead(summaryUrl, revision, request, onUnauthorized, isSummary, summaryCursor !== undefined, staleSummary);
  const summary = summaryResult?.data;
  const detailRetained = summary !== undefined && Date.parse(range.start) >= summary.window.detailFrom;
  const detailsUrl = readable && detailOpen && detailRetained ? `/api/analytics/details?${query(range, group, filters, undefined, detailCursor)}` : undefined;
  const detailsResult = useRead(detailsUrl, revision, request, onUnauthorized, isDetails, detailCursor !== undefined, staleDetail);
  const detail = detailsResult?.data;

  // reset cursors when an exact query owner changes
  const resetPages = () => { setSummaryPages([]); setDetailPages([]); setNotice(''); };

  // change tabs without changing the selected workspace or filter
  const changeGroup = (next: Group) => { setGroup(next); setSort(initialSort); resetPages(); };

  // support keyboard movement through the analytics tabs
  const moveTab = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = groupKeys.indexOf(group);
    const next = event.key === 'ArrowRight' ? groupKeys[(index + 1) % groupKeys.length] : event.key === 'ArrowLeft' ? groupKeys[(index + groupKeys.length - 1) % groupKeys.length] : event.key === 'Home' ? groupKeys[0] : event.key === 'End' ? groupKeys.at(-1) : undefined;
    // leave other keys to the browser
    if (next === undefined) return;
    event.preventDefault();
    changeGroup(next);
    tabButtons.current[next]?.focus();
  };

  // change one filter without reusing cursors from a different cohort
  const setFilter = (field: keyof Filters, value: string) => {
    // changing an already-selected filter does not refetch
    if (filters[field] === value) return;
    setFilters(previous => ({ ...previous, [field]: value }));
    resetPages();
  };

  // choose a new range or expose editable utc dates
  const selectPreset = (value: string) => {
    setPreset(value);
    // keep the current range when switching to custom
    if (value !== 'custom') { setRange(datePreset(Number(value))); resetPages(); }
  };

  // don't reuse cohort pages after changing date
  const selectDate = (key: keyof DateRange, value: string) => { setRange(current => ({ ...current, [key]: value })); resetPages(); };

  // open scoped metadata for an exact comparison row
  const inspectRow = (id: string) => {
    // ignore table actions without a valid identity
    if (group === 'global' || !isAnalyticsScope(id)) return;
    setFilter(group, id);
    setDetailOpen(true);
  };

  // a refresh restarts both bounded pages
  const refresh = () => { resetPages(); setRevision(current => current + 1); };

  return <dialog ref={dialog} className="analytics-dialog" aria-modal="true" aria-labelledby="analytics-title" onCancel={event => { /* leave open state to the dashboard */ event.preventDefault(); onClose(); }}>
    <header className="analytics-header">
      <div><p>REMOTE AGENT CONSOLE</p><h2 id="analytics-title" tabIndex={-1} ref={heading}>Analytics</h2><span>Local activity · metadata only</span></div>
      <button type="button" className="outline-button" onClick={onClose}>Close analytics</button>
    </header>
    {target === 'unavailable' ? <div className="analytics-content"><p role="status">Analytics target unavailable. Return to its worktree or agent to select a current target.</p></div> : <div className="analytics-content">
      <div className="analytics-tabs" role="tablist" aria-label="Analytics views" onKeyDown={moveTab}>
        {groupKeys.map(key => <button type="button" key={key} ref={button => { /* retain the current tab stop */ tabButtons.current[key] = button; }} id={`analytics-tab-${key}`} role="tab" aria-selected={group === key} aria-controls="analytics-panel" tabIndex={group === key ? 0 : -1} onClick={() => changeGroup(key)}>{groups[key]}</button>)}
      </div>
      <div role="tabpanel" id="analytics-panel" aria-labelledby={`analytics-tab-${group}`} className="analytics-panel">
        <div className="analytics-filters" aria-label="Analytics filters">
          <label>Date range (UTC)<select value={preset} onChange={event => selectPreset(event.target.value)}><option value="1">Today</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="custom">Custom dates</option></select></label>
          {preset === 'custom' && <><label>Start date<input type="date" min={datePreset(365).start} max={utcDate(Date.now())} value={range.start} onChange={event => selectDate('start', event.target.value)} /></label><label>End date<input type="date" min={datePreset(365).start} max={utcDate(Date.now())} value={range.end} onChange={event => selectDate('end', event.target.value)} /></label></>}
          <ScopeFilter kind="worktree" value={filters.worktree} options={summary?.scopes.worktrees ?? []} onChange={value => setFilter('worktree', value)} />
          <ScopeFilter kind="agent" value={filters.agent} options={summary?.scopes.agents ?? []} onChange={value => setFilter('agent', value)} />
          <label>Agent kind<select value={filters.kind} onChange={event => setFilter('kind', event.target.value)}><option value="">All kinds</option>{Object.entries(kinds).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <label>Tool<select value={filters.tool} onChange={event => setFilter('tool', event.target.value)}><option value="">All tools</option>{Object.entries(tools).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <button className="outline-button" type="button" onClick={refresh} disabled={!readable}>Refresh</button>
        </div>
        <p className="analytics-note">Model breakdown is unavailable until reliable model identity is reported.{filters.tool !== '' && ' This view includes only observations attributed to the selected tool.'}</p>
        {notice && <p role="status">{notice}</p>}
        {!validRange ? <p className="analytics-empty" role="alert">Choose a valid UTC date range within the last 365 days.</p> : summaryResult === undefined ? <p className="analytics-empty" role="status">Loading analytics…</p> : summary === undefined ? <p className="analytics-empty" role="alert">{summaryResult.error === 'unavailable' ? 'Analytics is currently unavailable.' : 'Could not load analytics.'} Use Refresh to try again.</p> : <>
          <Coverage status={summary.status} codes={summary.reasons} />
          <p className="analytics-note">{range.start} through {range.end} (UTC). {summary.collectionStartedAt > 0 && `Collection since ${utcDate(summary.collectionStartedAt)} (UTC). `}{summary.retention.detailDays} days of details · {summary.retention.summaryDays} days of summaries.</p>
          <div className="analytics-cards">
            {headline.map(key => <div className="analytics-card" key={key}><span>{metrics[key]}</span><MetricReadout metric={key} measurement={summary.totals[key]} /></div>)}
          </div>
          <details className="analytics-metric-guide"><summary>All metrics and definitions</summary>
            <p>Human response is explicit question to accepted human answer. Follow-up is completion to the next human prompt, not human work. Agent first response excludes queue delay. Turn duration measures start to settlement. Total agent work can overlap across agents. Commits are observed worktree activity, not authorship. Unavailable means no supported measurement; ≈ denotes a histogram estimate.</p>
            <p>Queued prompts are saved to the RAC queue. Pending prompts and questions show current tracked state at refresh, not totals for the date range. They are available only when the range includes today (UTC). Failed and cancelled counts require an observed outcome. Dismissed questions are not answers; an expired tracking record does not prove a question went unanswered.</p>
            <dl>{metricKeys.map(key => <div key={key}><dt>{metrics[key]}</dt><dd><MetricReadout metric={key} measurement={summary.totals[key]} /></dd></div>)}</dl>
          </details>
          {group === 'global' ? <DailyTrend days={summary.days} /> : <>
            <Comparison summary={summary} group={group} sort={sort} onSort={next => { /* restart the comparison page */ setSort(next); setSummaryPages([]); }} onSelect={inspectRow} />
            <Pagination previous={summaryPages.length > 0} next={summary.nextCursor} onPrevious={() => setSummaryPages(pages => pages.slice(0, -1))} onNext={cursor => setSummaryPages(pages => [...pages, cursor])} />
          </>}
          <section className="analytics-details" aria-labelledby="analytics-details-heading">
            <div className="analytics-section-heading"><h3 id="analytics-details-heading">Observations</h3>
              <button className="outline-button" type="button" aria-expanded={detailOpen} disabled={!detailRetained} onClick={() => { /* toggle projected detail only */ setDetailOpen(open => !open); setDetailPages([]); }}>{detailOpen ? 'Hide observations' : 'View observations'}</button>
            </div>
            {!detailRetained ? <p className="analytics-note">Detailed observations are unavailable before {utcDate(summary.window.detailFrom)} (UTC).</p> : detailOpen ? detailsResult === undefined ? <p role="status">Loading observations…</p> : detail === undefined ? <p role="alert">Could not load observations.</p> : <>
              <Observations details={detail} />
              <Pagination previous={detailPages.length > 0} next={detail.nextCursor} onPrevious={() => setDetailPages(pages => pages.slice(0, -1))} onNext={cursor => setDetailPages(pages => [...pages, cursor])} />
            </> : null}
          </section>
        </>}
      </div>
    </div>}
  </dialog>;
}
