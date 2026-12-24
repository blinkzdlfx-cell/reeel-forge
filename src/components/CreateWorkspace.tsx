import { useEffect, useState } from "react";
import { CONFIG, type AspectRatio, type Mode, type StylePreset } from "../config.ts";
import {
  domainApi,
  errorMessage,
  readable,
  type CreateVersionRecord,
} from "../api.ts";
import type { CreateScene } from "../validators.ts";

type Props = {
  mode: Mode;
  onRefreshJobs: () => void;
};

export default function CreateWorkspace({ mode, onRefreshJobs }: Props) {
  const [brief, setBrief] = useState("");
  const [aspectRatio, setAspectRatio] = useState<AspectRatio>("16:9");
  const [fps, setFps] = useState<number>(30);
  const [duration, setDuration] = useState<number>(30);
  const [stylePreset, setStylePreset] = useState<StylePreset>("editorial-studio");
  const [versions, setVersions] = useState<CreateVersionRecord[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [activeSceneIdx, setActiveSceneIdx] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function loadProjects() {
    try {
      const res = await domainApi.createProjects();
      setVersions(res.versions || []);
      if (!activeId && res.versions?.length) {
        setActiveId(res.versions[0].id);
      }
    } catch (e) {
      setError(errorMessage(e, "Could not load CREATE projects."));
    }
  }

  useEffect(() => {
    void loadProjects();
    const timer = window.setInterval(() => void loadProjects(), 3500);
    return () => window.clearInterval(timer);
  }, []);

  const active = versions.find((v) => v.id === activeId) || null;
  const activeScene: CreateScene | null = active?.scenes_json[activeSceneIdx] || active?.scenes_json[0] || null;

  async function createDraft() {
    if (!brief.trim()) return;
    setBusy(true);
    setError("");
    try {
      const res = await domainApi.createNew({
        brief: brief.trim(),
        mode,
        aspect_ratio: aspectRatio,
        fps,
        target_duration_seconds: duration,
        style_preset: stylePreset,
      });
      setBrief("");
      setActiveId(res.version.id);
      setActiveSceneIdx(0);
      await loadProjects();
      if (mode === "automatic") {
        await domainApi.createRenderVersion(res.version.id);
        await loadProjects();
        onRefreshJobs();
      }
    } catch (e) {
      setError(errorMessage(e, "Could not create motion-graphics project."));
    } finally {
      setBusy(false);
    }
  }

  async function updateScene(idx: number, patch: Partial<CreateScene>) {
    if (!active) return;
    const nextScenes = active.scenes_json.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    setBusy(true);
    setError("");
    try {
      await domainApi.createUpdateVersion(active.id, { scenes_json: nextScenes });
      await loadProjects();
    } catch (e) {
      setError(errorMessage(e, "Could not save scene update."));
    } finally {
      setBusy(false);
    }
  }

  async function triggerRender() {
    if (!active) return;
    setBusy(true);
    setError("");
    try {
      await domainApi.createRenderVersion(active.id);
      await loadProjects();
      onRefreshJobs();
    } catch (e) {
      setError(errorMessage(e, "Could not start render job."));
    } finally {
      setBusy(false);
    }
  }

  const ratioClass = active?.aspect_ratio === "9:16" ? "ratio-vertical" : active?.aspect_ratio === "1:1" ? "ratio-square" : "ratio-wide";

  return (
    <section className="page-section studio-page">
      <div className="page-title">
        <p className="eyebrow">03 / GENERATE</p>
        <h1>CREATE <em>studio.</em></h1>
        <p>Turn a creative brief into validated motion-graphics scenes rendered in an isolated pipeline.</p>
      </div>

      <div className="studio-card">
        <div className="field-group">
          <label htmlFor="create-brief">Creative brief</label>
          <textarea
            id="create-brief"
            className="studio-textarea"
            rows={3}
            placeholder="Describe your video idea in 2–4 sentences (hook, key beats, takeaway)…"
            value={brief}
            onChange={(e) => setBrief(e.target.value)}
          />
        </div>

        <div className="studio-row wrap-row">
          <div className="field-group small">
            <label htmlFor="create-ratio">Aspect</label>
            <select id="create-ratio" className="studio-select" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value as AspectRatio)}>
              <option value="16:9">16:9 Landscape</option>
              <option value="9:16">9:16 Vertical</option>
              <option value="1:1">1:1 Square</option>
            </select>
          </div>
          <div className="field-group small">
            <label htmlFor="create-fps">FPS</label>
            <select id="create-fps" className="studio-select" value={fps} onChange={(e) => setFps(Number(e.target.value))}>
              {CONFIG.create.allowedFps.map((f) => <option key={f} value={f}>{f} fps</option>)}
            </select>
          </div>
          <div className="field-group small">
            <label htmlFor="create-duration">Duration (s)</label>
            <input id="create-duration" className="studio-input" type="number" min={8} max={120} value={duration} onChange={(e) => setDuration(Number(e.target.value))} />
          </div>
          <div className="field-group small">
            <label htmlFor="create-style">Style preset</label>
            <select id="create-style" className="studio-select" value={stylePreset} onChange={(e) => setStylePreset(e.target.value as StylePreset)}>
              {CONFIG.create.stylePresets.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
            </select>
          </div>
        </div>

        <button className="primary touch-btn" disabled={!brief.trim() || busy} onClick={() => void createDraft()}>
          {busy ? "Generating…" : mode === "automatic" ? "Create & render video" : "Draft script & storyboard"}<span>↗</span>
        </button>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      {versions.length > 0 && (
        <div className="saved-strip">
          <span className="eyebrow">PROJECTS & VERSIONS</span>
          <div className="chip-row">
            {versions.map((v) => (
              <button key={v.id} className={activeId === v.id ? "chip active" : "chip"} onClick={() => { setActiveId(v.id); setActiveSceneIdx(0); }}>
                v{v.version} · {v.aspect_ratio} · {readable(v.status)}
              </button>
            ))}
          </div>
        </div>
      )}

      {active && activeScene && (
        <div className="studio-split">
          <div className="studio-player-col">
            <div
              className={`scene-stage ${ratioClass}`}
              style={{
                backgroundColor: activeScene.background_color,
                color: activeScene.text_color,
              }}
            >
              <span className="scene-stage-tag" style={{ color: activeScene.accent_color }}>
                SCENE {activeScene.order} · {activeScene.template.toUpperCase()} · {activeScene.duration_seconds}s
              </span>
              <h3>{activeScene.headline}</h3>
              <p>{activeScene.body}</p>
            </div>

            <div className="chip-row">
              {active.scenes_json.map((s, idx) => (
                <button
                  key={s.id}
                  className={idx === activeSceneIdx ? "chip active" : "chip"}
                  onClick={() => setActiveSceneIdx(idx)}
                >
                  {s.order}. {readable(s.template)} ({s.duration_seconds}s)
                </button>
              ))}
            </div>
          </div>

          <div className="studio-panel-col">
            <div className="studio-card">
              <div className="panel-heading">
                <span className="eyebrow">SCENE {activeScene.order} EDITOR</span>
                <span className={"job-status " + (active.status === "ready" ? "succeeded" : active.status === "failed" || active.status === "cancelled" ? "failed" : "running")}>
                  {readable(active.status)}
                </span>
              </div>

              <div className="field-group">
                <label htmlFor="scene-headline">Headline</label>
                <input
                  id="scene-headline"
                  className="studio-input"
                  value={activeScene.headline}
                  onChange={(e) => void updateScene(activeSceneIdx, { headline: e.target.value })}
                />
              </div>

              <div className="field-group">
                <label htmlFor="scene-body">Copy</label>
                <textarea
                  id="scene-body"
                  className="studio-textarea"
                  rows={3}
                  value={activeScene.body}
                  onChange={(e) => void updateScene(activeSceneIdx, { body: e.target.value })}
                />
              </div>

              <div className="studio-row">
                <div className="field-group small">
                  <label htmlFor="scene-dur">Duration (s)</label>
                  <input
                    id="scene-dur"
                    className="studio-input"
                    type="number"
                    min={2}
                    max={30}
                    value={activeScene.duration_seconds}
                    onChange={(e) => void updateScene(activeSceneIdx, { duration_seconds: Math.max(2, Number(e.target.value || 4)) })}
                  />
                </div>
                <div className="field-group small">
                  <label htmlFor="scene-accent">Accent</label>
                  <input
                    id="scene-accent"
                    className="studio-color"
                    type="color"
                    value={activeScene.accent_color}
                    onChange={(e) => void updateScene(activeSceneIdx, { accent_color: e.target.value })}
                  />
                </div>
              </div>

              <div className="sticky-action-bar">
                <span className="muted-label">Isolated render · HyperFrames v{CONFIG.create.hyperframesVersion} (fails explicitly on error)</span>
                <button className="primary touch-btn" disabled={busy || active.status === "rendering"} onClick={() => void triggerRender()}>
                  {active.status === "rendering" ? "Rendering…" : active.status === "failed" ? "Retry render MP4" : "Render MP4"}<span>↗</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
