import { useEffect, useState } from "react";
import type { CropMode, EditAspectRatio, Mode } from "../config.ts";
import {
  domainApi,
  errorMessage,
  readable,
  type Asset,
  type EditPlanRecord,
  type EditVersionRecord,
} from "../api.ts";
import type { EditOperation } from "../validators.ts";

type Props = {
  mode: Mode;
  assets: Asset[];
  initialAssetId?: string | null;
  onRefreshJobs: () => void;
};

export default function EditWorkspace({ mode, assets, initialAssetId, onRefreshJobs }: Props) {
  const readyAssets = assets.filter((a) => a.upload_status === "ready");
  const [sourceAssetId, setSourceAssetId] = useState(initialAssetId || "");
  const [instruction, setInstruction] = useState("");
  const [aspectRatio, setAspectRatio] = useState<EditAspectRatio>("source");
  const [cropMode, setCropMode] = useState<CropMode>("center");
  const [trimStartSec, setTrimStartSec] = useState("");
  const [trimEndSec, setTrimEndSec] = useState("");
  const [addCaptions, setAddCaptions] = useState(false);
  const [plans, setPlans] = useState<EditPlanRecord[]>([]);
  const [versions, setVersions] = useState<EditVersionRecord[]>([]);
  const [activePlanId, setActivePlanId] = useState<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (initialAssetId) setSourceAssetId(initialAssetId);
  }, [initialAssetId]);

  async function loadData() {
    try {
      const res = await domainApi.editProjects();
      setPlans(res.plans || []);
      setVersions(res.versions || []);
      if (!activePlanId && res.plans?.length) {
        setActivePlanId(res.plans[0].id);
      }
    } catch (e) {
      setError(errorMessage(e, "Could not load EDIT projects."));
    }
  }

  useEffect(() => {
    void loadData();
    const timer = window.setInterval(() => void loadData(), 3500);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!sourceAssetId) {
      setPreviewUrl(null);
      return;
    }
    void domainApi.assetUrl(sourceAssetId, "inline").then((res) => setPreviewUrl(res.download.url)).catch(() => setPreviewUrl(null));
  }, [sourceAssetId]);

  const activePlan = plans.find((p) => p.id === activePlanId) || null;

  async function generatePlan() {
    if (!sourceAssetId) return;
    setBusy(true);
    setError("");
    try {
      const res = await domainApi.editGeneratePlan({
        source_asset_id: sourceAssetId,
        instruction: instruction.trim() || undefined,
        mode,
        aspect_ratio: aspectRatio,
      });
      setActivePlanId(res.plan.id);
      await loadData();
    } catch (e) {
      setError(errorMessage(e, "Could not generate edit plan."));
    } finally {
      setBusy(false);
    }
  }

  async function saveManualAdjustments() {
    if (!activePlan) return;
    setBusy(true);
    setError("");
    try {
      const ops: EditOperation[] = [...(activePlan.plan_json.operations || [])].filter((op) => op.type !== "trim" && op.type !== "captions");
      const startNum = Number(trimStartSec);
      const endNum = Number(trimEndSec);
      if (trimStartSec !== "" && trimEndSec !== "" && Number.isFinite(startNum) && Number.isFinite(endNum) && endNum > startNum) {
        ops.push({ type: "trim", start_ms: Math.round(startNum * 1000), end_ms: Math.round(endNum * 1000), accepted: true });
      }
      if (addCaptions) {
        ops.push({ type: "captions", source: "active_transcript", granularity: "segment", style: { position: "bottom" }, accepted: true });
      }
      const saved = await domainApi.editSavePlan({
        project_id: activePlan.project_id,
        source_asset_id: activePlan.source_asset_id,
        mode,
        instruction: instruction.trim() || activePlan.instruction || undefined,
        plan_json: {
          version: activePlan.version + 1,
          source_asset_id: activePlan.source_asset_id,
          output: { aspect_ratio: aspectRatio, crop_mode: cropMode, fps: activePlan.plan_json.output?.fps ?? null },
          operations: ops,
        },
      });
      setActivePlanId(saved.plan.id);
      await loadData();
    } catch (e) {
      setError(errorMessage(e, "Could not save adjusted edit plan."));
    } finally {
      setBusy(false);
    }
  }

  async function toggleOperation(idx: number) {
    if (!activePlan) return;
    const ops = [...activePlan.plan_json.operations];
    const target = ops[idx];
    if (!target) return;
    ops[idx] = { ...target, accepted: target.accepted === false ? true : false };
    setBusy(true);
    setError("");
    try {
      const saved = await domainApi.editSavePlan({
        project_id: activePlan.project_id,
        source_asset_id: activePlan.source_asset_id,
        mode,
        instruction: activePlan.instruction || undefined,
        plan_json: { ...activePlan.plan_json, version: activePlan.version + 1, operations: ops },
      });
      setActivePlanId(saved.plan.id);
      await loadData();
    } catch (e) {
      setError(errorMessage(e, "Could not update edit operation."));
    } finally {
      setBusy(false);
    }
  }

  async function approveAndRender() {
    if (!activePlan) return;
    setBusy(true);
    setError("");
    try {
      await domainApi.editApprovePlan(activePlan.id);
      await loadData();
      onRefreshJobs();
    } catch (e) {
      setError(errorMessage(e, "Could not approve and start render."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page-section studio-page">
      <div className="page-title">
        <p className="eyebrow">02 / TRANSFORM</p>
        <h1>EDIT <em>studio.</em></h1>
        <p>Non-destructive, schema-validated edit plans with an explicit approval gate before rendering.</p>
      </div>

      <div className="studio-card">
        <div className="studio-row">
          <div className="field-group">
            <label htmlFor="edit-asset">Source video</label>
            <select id="edit-asset" className="studio-select" value={sourceAssetId} onChange={(e) => setSourceAssetId(e.target.value)}>
              <option value="">Select a ready asset…</option>
              {readyAssets.map((a) => (
                <option key={a.id} value={a.id}>{a.original_filename || a.id}</option>
              ))}
            </select>
          </div>
          <div className="field-group small">
            <label htmlFor="edit-aspect">Aspect ratio</label>
            <select id="edit-aspect" className="studio-select" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value as EditAspectRatio)}>
              <option value="source">Original</option>
              <option value="9:16">9:16 Vertical</option>
              <option value="16:9">16:9 Landscape</option>
              <option value="1:1">1:1 Square</option>
            </select>
          </div>
        </div>

        <div className="studio-row">
          <input
            className="studio-input"
            placeholder="Optional instruction (e.g. 'Add segment captions and a hook title for 9:16')"
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
          <button className="primary touch-btn" disabled={!sourceAssetId || busy} onClick={() => void generatePlan()}>
            {busy ? "Planning…" : "Generate plan"}<span>↗</span>
          </button>
        </div>
      </div>

      {error && <p className="error" role="alert">{error}</p>}

      {previewUrl && (
        <div className="studio-card compact">
          <p className="eyebrow">ORIGINAL SOURCE PREVIEW (UNMODIFIED)</p>
          <video controls playsInline src={previewUrl} className="inline-media-player" />
        </div>
      )}

      {plans.length > 0 && (
        <div className="saved-strip">
          <span className="eyebrow">EDIT PLANS</span>
          <div className="chip-row">
            {plans.map((p) => (
              <button key={p.id} className={activePlanId === p.id ? "chip active" : "chip"} onClick={() => setActivePlanId(p.id)}>
                Plan v{p.version} · {readable(p.approval_status)}
              </button>
            ))}
          </div>
        </div>
      )}

      {activePlan && (
        <div className="studio-card">
          <div className="panel-heading">
            <div>
              <p className="eyebrow">PLAN v{activePlan.version} · {activePlan.plan_json.output.aspect_ratio}</p>
              <h2>Review proposed changes</h2>
            </div>
            <span className={"job-status " + (activePlan.approval_status === "approved" ? "succeeded" : "")}>
              {readable(activePlan.approval_status)}
            </span>
          </div>

          <div className="op-list">
            {activePlan.plan_json.operations.map((op, idx) => (
              <div key={idx} className={op.accepted === false ? "op-card muted-op" : "op-card"}>
                <div>
                  <strong>{readable(op.type)}</strong>
                  <small>{JSON.stringify(op)}</small>
                </div>
                <button className="text-action touch-link" disabled={busy} onClick={() => void toggleOperation(idx)}>
                  {op.accepted === false ? "Include" : "Exclude"}
                </button>
              </div>
            ))}
          </div>

          {mode !== "automatic" && (
            <div className="manual-controls">
              <p className="eyebrow">MANUAL ADJUSTMENTS</p>
              <div className="studio-row">
                <input className="studio-input" type="number" min="0" placeholder="Trim start (sec)" value={trimStartSec} onChange={(e) => setTrimStartSec(e.target.value)} />
                <input className="studio-input" type="number" min="1" placeholder="Trim end (sec)" value={trimEndSec} onChange={(e) => setTrimEndSec(e.target.value)} />
                <select className="studio-select" value={cropMode} onChange={(e) => setCropMode(e.target.value as CropMode)}>
                  <option value="center">Crop center</option>
                  <option value="fit_pad">Fit & pad</option>
                </select>
              </div>
              <label className="consent-check">
                <input type="checkbox" checked={addCaptions} onChange={(e) => setAddCaptions(e.target.checked)} />
                <span>Include segment-level captions from active WATCH transcript</span>
              </label>
              <button className="secondary touch-btn" disabled={busy} onClick={() => void saveManualAdjustments()}>
                Save new plan version <span>→</span>
              </button>
            </div>
          )}

          <div className="sticky-action-bar">
            <span className="muted-label">Original file stays untouched.</span>
            <button className="primary touch-btn" disabled={busy} onClick={() => void approveAndRender()}>
              {activePlan.approval_status === "approved" ? "Re-render export" : "Approve & render"}<span>↗</span>
            </button>
          </div>
        </div>
      )}

      {versions.length > 0 && (
        <div className="studio-card compact">
          <p className="eyebrow">VERSION HISTORY</p>
          <div className="asset-list">
            {versions.map((v) => (
              <div className="asset-row" key={v.id}>
                <span>
                  <strong>Export version ({v.id.slice(0, 8)})</strong>
                  <small>{readable(v.status)}{v.duration_seconds ? ` · ${v.duration_seconds}s` : ""}</small>
                </span>
                <span className={"job-status " + (v.status === "ready" ? "succeeded" : v.status === "failed" || v.status === "cancelled" ? "failed" : "running")}>{readable(v.status)}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
