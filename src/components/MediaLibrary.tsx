import { useState } from "react";
import { formatBytes } from "../config.ts";
import { domainApi, errorMessage, readable, type Asset, type UsageSummary } from "../api.ts";
import type { UploadCheckpoint } from "../upload-checkpoints.ts";

type Props = {
  assets: Asset[];
  checkpoints: UploadCheckpoint[];
  usage: UsageSummary | null;
  uploadBusy: boolean;
  onStartUpload: (file: File) => void;
  onResumeCheckpoint: (cp: UploadCheckpoint) => void;
  onDiscardCheckpoint: (assetId: string) => void;
  onOpenWatch: (assetId: string) => void;
  onOpenEdit: (assetId: string) => void;
  onDelete: (assetId: string) => void;
};

export default function MediaLibrary({
  assets,
  checkpoints,
  usage,
  uploadBusy,
  onStartUpload,
  onResumeCheckpoint,
  onDiscardCheckpoint,
  onOpenWatch,
  onOpenEdit,
  onDelete,
}: Props) {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewName, setPreviewName] = useState("");
  const [previewMime, setPreviewMime] = useState("");
  const [err, setErr] = useState("");
  const [pickedFile, setPickedFile] = useState<File | null>(null);

  async function openPreview(asset: Asset) {
    setErr("");
    try {
      const result = await domainApi.assetUrl(asset.id, "inline");
      setPreviewUrl(result.download.url);
      setPreviewName(asset.original_filename || "Media preview");
      setPreviewMime(asset.mime_type || "video/mp4");
    } catch (e) {
      setErr(errorMessage(e, "Could not load inline preview."));
    }
  }

  async function downloadFile(asset: Asset) {
    setErr("");
    try {
      const result = await domainApi.assetUrl(asset.id, "attachment");
      const a = document.createElement("a");
      a.href = result.download.url;
      a.download = asset.original_filename || "download";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      setErr(errorMessage(e, "Could not prepare download."));
    }
  }

  const pct = usage ? Math.min(100, Math.round(usage.storage.ratio * 100)) : 0;

  return (
    <section className="page-section">
      <div className="page-title">
        <p className="eyebrow">YOUR FILES</p>
        <h1>Media <em>library.</em></h1>
        <p>Private source files, resumable multipart uploads, and inline preview.</p>
      </div>

      {usage && (
        <div className="quota-strip">
          <div className="quota-meta">
            <span>STORAGE QUOTA</span>
            <strong className={usage.storage.warning ? "warn-text" : ""}>
              {formatBytes(usage.storage.used_bytes)} / {formatBytes(usage.storage.limit_bytes)} ({pct}%)
            </strong>
          </div>
          <div className="progress-track">
            <span className={usage.storage.warning ? "warn-bar" : ""} style={{ width: `${Math.max(pct, usage.storage.used_bytes > 0 ? 2 : 0)}%` }} />
          </div>
        </div>
      )}

      <div className="library-toolbar">
        <span>{assets.length} stored assets</span>
        <div className="media-upload-inline">
          <input
            type="file"
            accept="video/*,audio/*,image/*"
            disabled={uploadBusy}
            onChange={(e) => setPickedFile(e.target.files?.[0] || null)}
          />
          <button
            className="primary touch-btn"
            disabled={!pickedFile || uploadBusy}
            onClick={() => {
              if (!pickedFile) return;
              onStartUpload(pickedFile);
              setPickedFile(null);
            }}
          >
            {uploadBusy ? "Uploading…" : "Upload media"}<span>↗</span>
          </button>
        </div>
      </div>

      {err && <p className="error" role="alert">{err}</p>}

      {checkpoints.length > 0 && (
        <div className="asset-list">
          <p className="eyebrow">UNFINISHED UPLOADS</p>
          {checkpoints.map((cp) => (
            <div className="asset-row" key={cp.assetId}>
              <span>
                <strong>{cp.filename}</strong>
                <small>{Object.values(cp.parts).filter((p) => p.etag).length} saved parts · {formatBytes(cp.size)}</small>
              </span>
              <span className="asset-actions">
                <button className="text-action touch-link" disabled={uploadBusy} onClick={() => onResumeCheckpoint(cp)}>Resume</button>
                <button className="text-action danger-action touch-link" disabled={uploadBusy} onClick={() => onDiscardCheckpoint(cp.assetId)}>Discard</button>
              </span>
            </div>
          ))}
        </div>
      )}

      {previewUrl && (
        <div className="preview-modal" role="dialog" aria-label={previewName}>
          <div className="preview-modal-inner">
            <div className="panel-heading">
              <strong>{previewName}</strong>
              <button className="quiet touch-btn" onClick={() => setPreviewUrl(null)}>Close ×</button>
            </div>
            {previewMime.startsWith("audio/") ? (
              <audio controls src={previewUrl} className="inline-media-player" />
            ) : previewMime.startsWith("image/") ? (
              <img src={previewUrl} alt={previewName} className="inline-media-player" />
            ) : (
              <video controls playsInline src={previewUrl} className="inline-media-player" />
            )}
          </div>
        </div>
      )}

      {assets.length === 0 ? (
        <div className="empty-library">
          <span className="empty-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M3 7.5h6l1.8 2H21v9H3v-11Zm0 0V5h6l1.8 2H21v4" /></svg></span>
          <h2>Your library is ready</h2>
          <p>Upload a video, audio, or image file above to preview it and open it in WATCH or EDIT.</p>
        </div>
      ) : (
        <div className="library-grid">
          {assets.map((asset) => (
            <article className="library-card" key={asset.id}>
              <div className="library-file-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M6 3.5h8l4 4V20H6V3.5Zm8 0v4h4M9 12h6M9 15.5h6" /></svg></div>
              <div className="library-file-info">
                <strong>{asset.original_filename || "Media file"}</strong>
                <small>{formatBytes(asset.byte_size)} · {readable(asset.upload_status)}</small>
              </div>
              <div className="library-card-actions">
                {asset.upload_status === "ready" && (
                  <>
                    <button className="text-action touch-link" onClick={() => void openPreview(asset)}>Preview</button>
                    <button className="text-action touch-link" onClick={() => onOpenWatch(asset.id)}>WATCH</button>
                    <button className="text-action touch-link" onClick={() => onOpenEdit(asset.id)}>EDIT</button>
                    <button className="text-action touch-link" onClick={() => void downloadFile(asset)}>Download</button>
                  </>
                )}
                <button className="text-action danger-action touch-link" onClick={() => onDelete(asset.id)}>Delete</button>
              </div>
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
