import { formatBytes } from "../config.ts";
import { readable, type Job, type JobEvent, type UsageSummary } from "../api.ts";

type Props = {
  jobs: Job[];
  jobsError: string;
  jobBusy: boolean;
  simulateFailure: boolean;
  events: JobEvent[];
  eventsFor: string | null;
  usage: UsageSummary | null;
  onToggleSimulate: (value: boolean) => void;
  onStartTest: () => void;
  onJobAction: (id: string, action: "cancel" | "retry") => void;
  onShowEvents: (id: string) => void;
};

export default function ActivityMonitor({
  jobs,
  jobsError,
  jobBusy,
  simulateFailure,
  events,
  eventsFor,
  usage,
  onToggleSimulate,
  onStartTest,
  onJobAction,
  onShowEvents,
}: Props) {
  const storagePct = usage ? Math.min(100, Math.round(usage.storage.ratio * 100)) : 0;
  const aiPct = usage ? Math.min(100, Math.round(usage.workers_ai.ratio * 100)) : 0;

  return (
    <section className="page-section">
      <div className="page-title">
        <p className="eyebrow">SYSTEM MONITOR</p>
        <h1>Processing <em>activity.</em></h1>
        <p>Review job stages, recovery attempts, event history, and free-tier quotas.</p>
      </div>

      {usage && (
        <div className="quota-grid">
          <div className="quota-card">
            <span className="eyebrow">STORAGE</span>
            <strong>{formatBytes(usage.storage.used_bytes)} / {formatBytes(usage.storage.limit_bytes)}</strong>
            <div className="progress-track">
              <span className={usage.storage.warning ? "warn-bar" : ""} style={{ width: `${Math.max(storagePct, usage.storage.used_bytes > 0 ? 2 : 0)}%` }} />
            </div>
            <small>{usage.storage.warning ? "Approaching free-tier limit (≥80%)." : `${storagePct}% of free quota used`}</small>
          </div>
          <div className="quota-card">
            <span className="eyebrow">WORKERS AI ({usage.workers_ai.period_key})</span>
            <strong>{usage.workers_ai.used_neurons.toFixed(1)} / {usage.workers_ai.limit_neurons} neurons</strong>
            <div className="progress-track">
              <span className={usage.workers_ai.warning ? "warn-bar" : ""} style={{ width: `${Math.max(aiPct, usage.workers_ai.used_neurons > 0 ? 2 : 0)}%` }} />
            </div>
            <small>{usage.workers_ai.warning ? "Daily neuron budget warning (≥80%)." : `${aiPct}% of daily neuron quota`}</small>
          </div>
        </div>
      )}

      <div className="activity-toolbar">
        <label className="test-toggle">
          <input type="checkbox" checked={simulateFailure} onChange={(e) => onToggleSimulate(e.target.checked)} />
          Simulate one failure
        </label>
        <button className="primary job-start touch-btn" disabled={jobBusy} onClick={onStartTest}>
          {jobBusy ? "Working…" : simulateFailure ? "Run recovery test" : "Run system test"}<span>↗</span>
        </button>
      </div>

      {jobsError && <p className="error" role="alert">{jobsError}</p>}

      {jobs.length === 0 ? (
        <p className="empty-jobs">No activity yet.</p>
      ) : (
        <div className="job-list">
          {jobs.map((job) => (
            <article className="job-item" key={job.id}>
              <div className="job-title-row">
                <div>
                  <strong>{readable(job.job_type)}</strong>
                  <span className={"job-status " + job.status}>{readable(job.status)}</span>
                </div>
                <span className="job-attempt">{job.attempt}/{job.max_attempts || 3}</span>
              </div>
              <div className="job-stage">{job.product} · {readable(job.stage || "queued")}</div>
              <div className="progress-track"><span style={{ width: job.progress + "%" }} /></div>
              {job.error_code && <p className="error-code">{readable(job.error_code)}</p>}
              {job.cancel_requested_at && <p className="error-code">Cancellation requested</p>}
              <div className="job-actions">
                <button className="text-action touch-link" onClick={() => onShowEvents(job.id)}>
                  {eventsFor === job.id ? "Hide history" : "History"}
                </button>
                {(job.status === "queued" || job.status === "running") && (
                  <button className="text-action danger-action touch-link" disabled={jobBusy} onClick={() => onJobAction(job.id, "cancel")}>
                    Cancel
                  </button>
                )}
                {job.status === "failed" && job.attempt < (job.max_attempts || 3) && (
                  <button className="text-action touch-link" disabled={jobBusy} onClick={() => onJobAction(job.id, "retry")}>
                    Retry
                  </button>
                )}
              </div>
              {eventsFor === job.id && (
                <div className="event-list">
                  {events.map((event) => (
                    <div className="event-row" key={event.id}>
                      <span>{readable(event.event_type)}</span>
                      <span>{event.stage ? readable(event.stage) : ""}</span>
                      <time>{new Date(event.created_at).toLocaleString()}</time>
                    </div>
                  ))}
                </div>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
