import { useEffect, useRef, useState } from "react";
import { formatTimestamp, type Mode } from "../config.ts";
import {
  domainApi,
  errorMessage,
  readable,
  type Asset,
  type WatchAnalysisSummary,
  type WatchDetail,
} from "../api.ts";

type Props = {
  mode: Mode;
  assets: Asset[];
  initialAssetId?: string | null;
  onRefreshJobs: () => void;
};

type SubTab = "timeline" | "transcript" | "scenes" | "ask";

export default function WatchWorkspace({ mode, assets, initialAssetId, onRefreshJobs }: Props) {
  const readyAssets = assets.filter((a) => a.upload_status === "ready");
  const [selectedAssetId, setSelectedAssetId] = useState(initialAssetId || "");
  const [geminiConsent, setGeminiConsent] = useState(false);
  const [analyses, setAnalyses] = useState<WatchAnalysisSummary[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [detail, setDetail] = useState<WatchDetail | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<SubTab>("timeline");
  const [search, setSearch] = useState("");
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [draftSegments, setDraftSegments] = useState<Array<{ start_ms: number; end_ms: number; text: string }>>([]);
  const videoRef = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    if (initialAssetId) setSelectedAssetId(initialAssetId);
  }, [initialAssetId]);

  async function loadList() {
    try {
      const res = await domainApi.watchList();
      setAnalyses(res.analyses || []);
      if (!activeId && res.analyses?.length) {
        setActiveId(res.analyses[0].id);
      }
    } catch (e) {
      setError(errorMessage(e, "Could not load WATCH analyses."));
    }
  }

  async function loadDetail(id: string) {
    try {
      const res = await domainApi.watchDetail(id);
      setDetail(res);
      setDraftSegments(res.transcript_segments.map((s) => ({ start_ms: s.start_ms, end_ms: s.end_ms, text: s.text })));
      if (res.analysis.asset_id) {
        const dl = await domainApi.assetUrl(res.analysis.asset_id, "inline").catch(() => null);
        if (dl) setVideoUrl(dl.download.url);
      }
    } catch (e) {
      setError(errorMessage(e, "Could not load analysis details."));
    }
  }

  useEffect(() => {
    void loadList();
  }, []);

  useEffect(() => {
    if (!activeId) return;
    void loadDetail(activeId);
    const timer = window.setInterval(() => {
      if (detail?.analysis.status === "queued" || detail?.analysis.status === "running") {
        void loadDetail(activeId);
        void loadList();
      }
    }, 2500);
    return () => window.clearInterval(timer);
  }, [activeId, detail?.analysis.status]);

  function seekTo(ms: number) {
    if (videoRef.current) {
      videoRef.current.currentTime = Math.max(0, ms / 1000);
      void videoRef.current.play().catch(() => undefined);
    }
  }

  async function runAnalyze() {
    if (!selectedAssetId) return;
    setBusy(true);
    setError("");
    try {
      const res = await domainApi.watchAnalyze(selectedAssetId, mode, geminiConsent);
      setActiveId(res.analysis.id);
      await loadList();
      await loadDetail(res.analysis.id);
      onRefreshJobs();
    } catch (e) {
      setError(errorMessage(e, "Could not start video analysis."));
    } finally {
      setBusy(false);
    }
  }

  async function saveTranscriptEdits() {
    if (!activeId || !draftSegments.length) return;
    setBusy(true);
    setError("");
    try {
      await domainApi.watchSaveTranscript(activeId, draftSegments);
      setEditingTranscript(false);
      await loadDetail(activeId);
    } catch (e) {
      setError(errorMessage(e, "Could not save transcript corrections."));
    } finally {
      setBusy(false);
    }
  }

  async function askQuestion(e: React.FormEvent) {
    e.preventDefault();
    if (!activeId || !question.trim()) return;
    setBusy(true);
    setError("");
    try {
      await domainApi.watchAsk(activeId, question.trim());
      setQuestion("");
      await loadDetail(activeId);
    } catch (e) {
      setError(errorMessage(e, "Could not answer question."));
    } finally {
      setBusy(false);
    }
  }

  const query = search.trim().toLowerCase();
  const filteredSegments = (detail?.transcript_segments || []).filter(
    (s) => !query || s.text.toLowerCase().includes(query)
  );
  const filteredObservations = (detail?.visual_observations || []).filter(
    (o) => !query || (o.observation || "").toLowerCase().includes(query) || o.selection_reason.toLowerCase().includes(query)
  );

  return (
    <section className="page-section studio-page">
      <div className="page-title">
        <p className="eyebrow">01 / UNDERSTAND</p>
        <h1>WATCH <em>studio.</em></h1>
        <p>Analyze a video once, explore its synchronized timeline, correct transcripts, and ask timestamp-grounded questions.</p>
      </div>

      <div className="studio-card">
        <div className="studio-row">
          <div className="field-group">
            <label htmlFor="watch-asset">Source media</label>
            <select
              id="watch-asset"
              className="studio-select"
              value={selectedAssetId}
              onChange={(e) => setSelectedAssetId(e.target.value)}
            >
              <option value="">Select a ready asset…</option>
              {readyAssets.map((a) => (
                <option key={a.id} value={a.id}>{a.original_filename || a.id}</option>
              ))}
            </select>
          </div>
          <button className="primary touch-btn" disabled={!selectedAssetId || busy} onClick={() => void runAnalyze()}>
            {busy ? "Starting…" : "Analyze video"}<span>↗</span>
          </button>
        </div>
        <label className="consent-check">
          <input type="checkbox" checked={geminiConsent} onChange={(e) => setGeminiConsent(e.target.checked)} />
          <span>Allow optional Gemini API Free processing for this job (off by default — local evidence ranking runs without external sharing).</span>
        </label>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      {analyses.length > 0 && (
        <div className="saved-strip">
          <span className="eyebrow">SAVED ANALYSES</span>
          <div className="chip-row">
            {analyses.map((a) => (
              <button
                key={a.id}
                className={activeId === a.id ? "chip active" : "chip"}
                onClick={() => setActiveId(a.id)}
              >
                {a.original_filename || "Analysis"} · {readable(a.status)}
              </button>
            ))}
          </div>
        </div>
      )}

      {detail && (
        <div className="studio-split">
          <div className="studio-player-col">
            {videoUrl ? (
              <video ref={videoRef} controls playsInline src={videoUrl} className="inline-media-player" />
            ) : (
              <div className="empty-player">No inline stream available for this asset.</div>
            )}

            {detail.metadata && (
              <div className="meta-badges">
                <span>{detail.metadata.width}×{detail.metadata.height}</span>
                <span>{detail.metadata.fps.toFixed(1)} fps</span>
                <span>{Math.round(detail.metadata.duration_seconds)}s</span>
                <span>{detail.metadata.container_format.toUpperCase()}</span>
              </div>
            )}

            {detail.analysis.summary && (
              <div className="studio-card compact">
                <p className="eyebrow">
                  GROUNDED SUMMARY{detail.analysis.transcription_status ? ` · TRANSCRIPTION ${detail.analysis.transcription_status.toUpperCase()}` : ""}
                </p>
                <p className="studio-copy">{detail.analysis.summary}</p>
              </div>
            )}

            {(detail.analysis.uncertainty_notes?.length || 0) > 0 && (
              <div className="studio-card compact">
                <p className="eyebrow">ANALYSIS LIMITATIONS & NOTES</p>
                <ul className="studio-copy">
                  {detail.analysis.uncertainty_notes?.map((note, idx) => (
                    <li key={idx}>{note}</li>
                  ))}
                </ul>
              </div>
            )}

            {(detail.analysis.important_moments?.length || 0) > 0 && (
              <div className="studio-card compact">
                <p className="eyebrow">IMPORTANT MOMENTS</p>
                <div className="chip-row">
                  {detail.analysis.important_moments?.map((m, idx) => (
                    <button key={idx} className="chip" onClick={() => seekTo(m.start_ms)}>
                      {formatTimestamp(m.start_ms)} · {m.label}
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="studio-panel-col">
            <div className="subtab-bar">
              {(["timeline", "transcript", "scenes", "ask"] as SubTab[]).map((tab) => (
                <button
                  key={tab}
                  className={subTab === tab ? "subtab active" : "subtab"}
                  onClick={() => setSubTab(tab)}
                >
                  {tab === "ask" ? "Ask Q&A" : readable(tab)}
                </button>
              ))}
            </div>

            {(subTab === "transcript" || subTab === "scenes") && (
              <input
                className="studio-input"
                type="search"
                placeholder="Search transcript or visual observations…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            )}

            {subTab === "timeline" && (
              <div className="timeline-list">
                {(detail.analysis.unified_timeline || []).length === 0 ? (
                  <p className="empty-jobs">{detail.analysis.status === "ready" ? "No timeline entries yet." : `Analysis is ${detail.analysis.status}…`}</p>
                ) : (
                  detail.analysis.unified_timeline?.map((item, idx) => (
                    <button key={idx} className="timeline-row" onClick={() => seekTo(item.timestamp_ms)}>
                      <span className="ts-pill">{formatTimestamp(item.timestamp_ms)}</span>
                      <span className="timeline-body">
                        <strong>{readable(item.label)}</strong>
                        <small>{item.detail}</small>
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}

            {subTab === "transcript" && (
              <div className="studio-stack">
                <div className="panel-heading">
                  <span className="eyebrow">
                    {detail.transcript ? `TRANSCRIPT v${detail.transcript.version}` : "TRANSCRIPT"}
                  </span>
                  {detail.transcript_segments.length > 0 && (
                    <button
                      className="text-action touch-link"
                      onClick={() => setEditingTranscript((v) => !v)}
                    >
                      {editingTranscript ? "Cancel" : "Edit transcript"}
                    </button>
                  )}
                </div>

                {editingTranscript ? (
                  <div className="studio-stack">
                    {draftSegments.map((seg, idx) => (
                      <div key={idx} className="segment-edit-row">
                        <span className="ts-pill">{formatTimestamp(seg.start_ms)}</span>
                        <input
                          className="studio-input"
                          value={seg.text}
                          onChange={(e) => {
                            const copy = [...draftSegments];
                            copy[idx] = { ...copy[idx], text: e.target.value };
                            setDraftSegments(copy);
                          }}
                        />
                      </div>
                    ))}
                    <button className="primary touch-btn" disabled={busy} onClick={() => void saveTranscriptEdits()}>
                      Save corrected version<span>↗</span>
                    </button>
                  </div>
                ) : (
                  <div className="timeline-list">
                    {filteredSegments.length === 0 ? (
                      <p className="empty-jobs">No matching transcript segments.</p>
                    ) : (
                      filteredSegments.map((seg) => (
                        <button key={seg.id} className="timeline-row" onClick={() => seekTo(seg.start_ms)}>
                          <span className="ts-pill">{formatTimestamp(seg.start_ms)}</span>
                          <span className="timeline-body">
                            <strong>{seg.text}</strong>
                            <small>
                              {seg.edited_by_owner ? "Owner corrected" : seg.speaker_label || "Transcript"}
                              {seg.uncertainty_flag ? " · Uncertain" : ""}
                            </small>
                          </span>
                        </button>
                      ))
                    )}
                  </div>
                )}
              </div>
            )}

            {subTab === "scenes" && (
              <div className="timeline-list">
                {filteredObservations.length === 0 ? (
                  <p className="empty-jobs">No visual observations match your search.</p>
                ) : (
                  filteredObservations.map((obs) => (
                    <button key={obs.id} className="timeline-row" onClick={() => seekTo(obs.timestamp_ms)}>
                      <span className="ts-pill">{formatTimestamp(obs.timestamp_ms)}</span>
                      <span className="timeline-body">
                        <strong>{readable(obs.selection_reason)}</strong>
                        <small>{obs.observation || "FFmpeg frame timestamp recorded (no visual description ran)"}</small>
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}

            {subTab === "ask" && (
              <div className="studio-stack">
                <form className="studio-row" onSubmit={(e) => void askQuestion(e)}>
                  <input
                    className="studio-input"
                    placeholder="Ask about what happens in this video…"
                    value={question}
                    onChange={(e) => setQuestion(e.target.value)}
                  />
                  <button className="primary touch-btn" disabled={busy || !question.trim()}>
                    Ask<span>→</span>
                  </button>
                </form>

                <div className="qa-list">
                  {(detail.qa || []).length === 0 ? (
                    <p className="empty-jobs">Ask a question to get answers grounded in saved timestamps.</p>
                  ) : (
                    detail.qa.map((entry) => (
                      <article className="studio-card compact" key={entry.id}>
                        <p className="eyebrow">Q · {entry.question}</p>
                        <p className="studio-copy">{entry.answer}</p>
                        {entry.citations.length > 0 && (
                          <div className="chip-row">
                            {entry.citations.map((c, idx) => (
                              <button key={idx} className="chip" onClick={() => seekTo(c.start_ms)}>
                                {formatTimestamp(c.start_ms)} · {c.kind}
                              </button>
                            ))}
                          </div>
                        )}
                      </article>
                    ))
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
