import { useEffect, useRef, useState } from "react";
import type { Mode, Product } from "./config.ts";
import { matchesUploadCheckpoint } from "./validators.ts";
import {
  api,
  domainApi,
  errorMessage,
  readable,
  type Asset,
  type Job,
  type JobEvent,
  type UsageSummary,
} from "./api.ts";
import {
  hashUploadChunk,
  listUploadCheckpoints,
  removeUploadCheckpoint,
  requestPersistentStorage,
  saveUploadCheckpoint,
  type UploadCheckpoint,
} from "./upload-checkpoints.ts";
import WatchWorkspace from "./components/WatchWorkspace.tsx";
import EditWorkspace from "./components/EditWorkspace.tsx";
import CreateWorkspace from "./components/CreateWorkspace.tsx";
import MediaLibrary from "./components/MediaLibrary.tsx";
import ActivityMonitor from "./components/ActivityMonitor.tsx";

type View = "overview" | "watch" | "edit" | "create" | "media" | "activity";
type UploadProgress = {
  phase: "preparing" | "uploading" | "waiting" | "resuming" | "verifying" | "complete" | "failed";
  loaded: number;
  total: number;
  percent: number;
};

function NavigationIcon({ name }: { name: string }) {
  const paths: Record<string, string> = {
    create: "M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3Zm7 11 .9 2.1L22 17l-2.1.9L19 20l-.9-2.1L16 17l2.1-.9L19 14Z",
    edit: "M4 16.5V20h3.5L19.8 7.7a2 2 0 0 0-2.8-2.8L4 17.9ZM15.6 6.3l2.1 2.1",
    library: "M4 7.5h6l1.7 2H20v9H4v-11Zm0 0V5h6l1.7 2H20v2.5",
  };
  return <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d={paths[name] || paths.library} /></svg>;
}

const products: { id: Product | "MEDIA"; label: string; title: string; description: string; number: string }[] = [
  { id: "CREATE", label: "START WITH AN IDEA", title: "Create a video", description: "Turn a brief into a polished motion-graphics video.", number: "01" },
  { id: "EDIT", label: "REFINE YOUR FOOTAGE", title: "Edit a video", description: "Shape existing footage with controlled, non-destructive edits.", number: "02" },
  { id: "MEDIA", label: "YOUR PROJECTS", title: "My videos", description: "Upload, preview, analyze, and manage your media.", number: "03" },
];

export default function App() {
  const [session, setSession] = useState<{ authenticated: boolean; setupRequired?: boolean } | null>(null);
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [mode, setMode] = useState<Mode>("automatic");
  const [view, setView] = useState<View>("overview");
  const [handoffAssetId, setHandoffAssetId] = useState<string | null>(null);
  const [status, setStatus] = useState("Connecting");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [jobsError, setJobsError] = useState("");
  const [jobBusy, setJobBusy] = useState(false);
  const [simulateFailure, setSimulateFailure] = useState(false);
  const [events, setEvents] = useState<JobEvent[]>([]);
  const [eventsFor, setEventsFor] = useState<string | null>(null);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState("");
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [assets, setAssets] = useState<Asset[]>([]);
  const [usage, setUsage] = useState<UsageSummary | null>(null);
  const [checkpoints, setCheckpoints] = useState<UploadCheckpoint[]>([]);
  const resumeRef = useRef<UploadCheckpoint | null>(null);
  const resumeInputRef = useRef<HTMLInputElement | null>(null);
  const [requestKey, setRequestKey] = useState(() => {
    const saved = sessionStorage.getItem("rf_test_job_idempotency");
    if (saved) return saved;
    const key = crypto.randomUUID();
    sessionStorage.setItem("rf_test_job_idempotency", key);
    return key;
  });

  useEffect(() => {
    api("/api/session")
      .then(async (s) => {
        setSession(s);
        const health = await api("/api/health").catch(() => ({ database: "unavailable" }));
        setStatus(health.database === "connected" ? "Connected" : "Unavailable");
      })
      .catch(() => {
        setSession({ authenticated: false });
        setStatus("Unavailable");
      });
  }, []);

  async function loadAssets() {
    try {
      const result = await api("/api/assets");
      setAssets(result.assets || []);
    } catch (e) {
      setUploadError(errorMessage(e, "Could not load media."));
    }
  }

  async function loadCheckpoints() {
    try {
      setCheckpoints(await listUploadCheckpoints());
    } catch (e) {
      setUploadError(errorMessage(e, "Could not load saved uploads."));
    }
  }

  async function loadUsage() {
    try {
      setUsage(await domainApi.usage());
    } catch {
      // Usage summary is best-effort
    }
  }

  async function loadJobs() {
    try {
      const result = await api("/api/jobs");
      setJobs(result.jobs || []);
      setJobsError("");
    } catch (e) {
      setJobsError(errorMessage(e, "Could not load activity."));
    }
  }

  useEffect(() => {
    if (!session?.authenticated) return;
    void loadCheckpoints();
    void loadAssets();
    void loadUsage();
    void loadJobs();
    const timer = window.setInterval(() => {
      void loadJobs();
      void loadUsage();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [session?.authenticated]);

  // Ensure cancelled resume file picker clears stale resume target (BUG-03)
  useEffect(() => {
    const el = resumeInputRef.current;
    if (!el) return;
    const onCancel = () => {
      resumeRef.current = null;
    };
    el.addEventListener("cancel", onCancel);
    return () => el.removeEventListener("cancel", onCancel);
  }, [session?.authenticated]);

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const endpoint = session?.setupRequired ? "/api/setup" : "/api/login";
      const s = await api(endpoint, { method: "POST", body: JSON.stringify({ password }) });
      setSession(s);
      setPassword("");
      setStatus("Connected");
    } catch (e) {
      setError(errorMessage(e, session?.setupRequired ? "Setup failed." : "Sign-in failed."));
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await api("/api/logout", { method: "POST" }).catch(() => undefined);
    setSession({ authenticated: false, setupRequired: false });
    setView("overview");
    setJobs([]);
    setAssets([]);
    setUsage(null);
  }

  async function startTest() {
    setJobBusy(true);
    setJobsError("");
    try {
      await api("/api/jobs/test", {
        method: "POST",
        body: JSON.stringify({ mode, idempotency_key: requestKey, simulate_failure: simulateFailure }),
      });
      const nextKey = crypto.randomUUID();
      sessionStorage.setItem("rf_test_job_idempotency", nextKey);
      setRequestKey(nextKey);
      await loadJobs();
    } catch (e) {
      setJobsError(errorMessage(e, "Could not start the job."));
    } finally {
      setJobBusy(false);
    }
  }

  async function jobAction(id: string, action: "cancel" | "retry") {
    setJobBusy(true);
    setJobsError("");
    try {
      await api("/api/jobs/" + id + "/" + action, { method: "POST" });
      await loadJobs();
    } catch (e) {
      setJobsError(errorMessage(e, "Job action failed."));
    } finally {
      setJobBusy(false);
    }
  }

  function waitForNetwork(): Promise<void> {
    if (navigator.onLine) return Promise.resolve();
    setUploadProgress((current) => (current ? { ...current, phase: "waiting" } : null));
    return new Promise((resolve) => {
      const done = () => {
        window.removeEventListener("online", done);
        resolve();
      };
      window.addEventListener("online", done, { once: true });
    });
  }

  async function putPart(url: string, blob: Blob, partNumber: number): Promise<string> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url);
      xhr.timeout = 120000;
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          const etag = xhr.getResponseHeader("ETag");
          if (etag) {
            resolve(etag);
            return;
          }
          reject(new Error("Part " + partNumber + " uploaded but storage did not expose its ETag."));
          return;
        }
        reject(new Error("Storage rejected part " + partNumber + " with HTTP " + xhr.status));
      };
      xhr.onerror = () => reject(new Error("Network error on part " + partNumber + "; online=" + navigator.onLine));
      xhr.ontimeout = () => reject(new Error("Timed out uploading part " + partNumber));
      xhr.onabort = () => reject(new Error("Upload aborted on part " + partNumber));
      xhr.send(blob);
    });
  }

  async function transferFile(file: File, existing?: UploadCheckpoint) {
    setUploadBusy(true);
    setUploadError("");
    setUploadProgress({ phase: "preparing", loaded: 0, total: file.size, percent: 0 });
    let checkpoint = existing;
    try {
      await requestPersistentStorage();
      if (checkpoint) {
        if (!matchesUploadCheckpoint(file, checkpoint)) {
          throw new Error("This is not the same file. Select the original file to resume safely.");
        }
        const server = await api("/api/assets/" + checkpoint.assetId + "/parts?upload_id=" + encodeURIComponent(checkpoint.uploadId));
        if (server.completed) {
          await removeUploadCheckpoint(checkpoint.assetId);
          setCheckpoints(await listUploadCheckpoints());
          setUploadProgress({ phase: "complete", loaded: file.size, total: file.size, percent: 100 });
          await loadAssets();
          await loadUsage();
          return;
        }
        const serverParts = Array.isArray(server.parts) ? (server.parts as Array<{ part_number: number; etag: string; size: number }>) : [];
        const confirmed: Array<{ PartNumber: number; ETag: string }> = [];
        let confirmedBytes = 0;
        for (const remote of serverParts) {
          const local = checkpoint.parts[String(remote.part_number)];
          if (!local?.sha256) throw new Error("A stored part is missing its local verification checkpoint. Discard and restart.");
          const blob = file.slice((remote.part_number - 1) * checkpoint.chunkSize, Math.min(remote.part_number * checkpoint.chunkSize, file.size));
          if (blob.size !== remote.size || (await hashUploadChunk(blob)) !== local.sha256) {
            throw new Error("The selected file does not match the saved upload.");
          }
          confirmed.push({ PartNumber: remote.part_number, ETag: remote.etag });
          confirmedBytes += blob.size;
          checkpoint.parts[String(remote.part_number)] = { ...local, etag: remote.etag };
        }
        checkpoint.updatedAt = Date.now();
        await saveUploadCheckpoint(checkpoint);
        setUploadProgress({ phase: "resuming", loaded: confirmedBytes, total: file.size, percent: Math.round((confirmedBytes / file.size) * 100) });
        const confirmedNumbers = new Set(confirmed.map((p) => p.PartNumber));
        for (let part = 1; part <= checkpoint.totalParts; part++) {
          if (confirmedNumbers.has(part)) continue;
          const blob = file.slice((part - 1) * checkpoint.chunkSize, Math.min(part * checkpoint.chunkSize, file.size));
          const sha256 = await hashUploadChunk(blob);
          const saved = checkpoint.parts[String(part)];
          if (saved && saved.sha256 !== sha256) throw new Error("File content mismatch detected.");
          checkpoint.parts[String(part)] = { sha256, size: blob.size, etag: null };
          checkpoint.updatedAt = Date.now();
          await saveUploadCheckpoint(checkpoint);
          let etag = "";
          for (let attempt = 1; attempt <= 8 && !etag; attempt++) {
            await waitForNetwork();
            try {
              const ticket = await api("/api/assets/" + checkpoint.assetId + "/part-url", {
                method: "POST",
                body: JSON.stringify({ upload_id: checkpoint.uploadId, part_number: part }),
              });
              etag = await putPart(ticket.url, blob, part);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const retryable = !navigator.onLine || /Network error|Timed out|HTTP 5\d\d|HTTP 408|HTTP 429/i.test(message);
              if (!retryable || attempt === 8) throw new Error("Upload stopped at part " + part + "/" + checkpoint.totalParts + ": " + message);
              setUploadProgress({ phase: "waiting", loaded: confirmedBytes, total: file.size, percent: Math.round((confirmedBytes / file.size) * 100) });
              if (!navigator.onLine) await waitForNetwork();
              else await new Promise((resolve) => window.setTimeout(resolve, Math.min(1000 * attempt, 5000)));
            }
          }
          checkpoint.parts[String(part)] = { sha256, size: blob.size, etag };
          checkpoint.updatedAt = Date.now();
          await saveUploadCheckpoint(checkpoint);
          confirmed.push({ PartNumber: part, ETag: etag });
          confirmedBytes += blob.size;
          setUploadProgress({ phase: "uploading", loaded: confirmedBytes, total: file.size, percent: Math.min(99, Math.round((confirmedBytes / file.size) * 100)) });
        }
        setUploadProgress({ phase: "verifying", loaded: file.size, total: file.size, percent: 100 });
        await api("/api/assets/" + checkpoint.assetId + "/complete", {
          method: "POST",
          body: JSON.stringify({ upload_id: checkpoint.uploadId, parts: confirmed.sort((a, b) => a.PartNumber - b.PartNumber) }),
        });
        await removeUploadCheckpoint(checkpoint.assetId);
        setCheckpoints(await listUploadCheckpoints());
      } else {
        const projectResult = await domainApi.createProject("WATCH", file.name);
        const projectId = projectResult.project.id as string;
        const signed = await api("/api/assets/upload-url", {
          method: "POST",
          body: JSON.stringify({ project_id: projectId, filename: file.name, content_type: file.type || "video/mp4", byte_size: file.size }),
        });
        const assetId = signed.asset.id as string;
        const uploadId = signed.upload.upload_id as string;
        const chunkSize = Number(signed.upload.chunk_size) || 8388608;
        const totalParts = Math.ceil(file.size / chunkSize);
        checkpoint = {
          assetId,
          uploadId,
          projectId,
          filename: file.name,
          size: file.size,
          lastModified: file.lastModified,
          mimeType: file.type || "video/mp4",
          chunkSize,
          totalParts,
          parts: {},
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        await saveUploadCheckpoint(checkpoint);
        setCheckpoints(await listUploadCheckpoints());
        const parts: Array<{ PartNumber: number; ETag: string }> = [];
        let confirmedBytes = 0;
        for (let part = 1; part <= totalParts; part++) {
          const blob = file.slice((part - 1) * chunkSize, Math.min(part * chunkSize, file.size));
          const sha256 = await hashUploadChunk(blob);
          checkpoint.parts[String(part)] = { sha256, size: blob.size, etag: null };
          checkpoint.updatedAt = Date.now();
          await saveUploadCheckpoint(checkpoint);
          let etag = "";
          for (let attempt = 1; attempt <= 8 && !etag; attempt++) {
            await waitForNetwork();
            if (attempt > 1) setUploadProgress({ phase: "resuming", loaded: confirmedBytes, total: file.size, percent: Math.round((confirmedBytes / file.size) * 100) });
            try {
              const ticket = await api("/api/assets/" + assetId + "/part-url", {
                method: "POST",
                body: JSON.stringify({ upload_id: uploadId, part_number: part }),
              });
              etag = await putPart(ticket.url, blob, part);
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              const retryable = !navigator.onLine || /Network error|Timed out|HTTP 5\d\d|HTTP 408|HTTP 429/i.test(message);
              if (!retryable || attempt === 8) throw new Error("Upload stopped at part " + part + "/" + totalParts + ": " + message);
              setUploadProgress({ phase: "waiting", loaded: confirmedBytes, total: file.size, percent: Math.round((confirmedBytes / file.size) * 100) });
              if (!navigator.onLine) await waitForNetwork();
              else await new Promise((resolve) => window.setTimeout(resolve, Math.min(1000 * attempt, 5000)));
            }
          }
          checkpoint.parts[String(part)] = { sha256, size: blob.size, etag };
          checkpoint.updatedAt = Date.now();
          await saveUploadCheckpoint(checkpoint);
          parts.push({ PartNumber: part, ETag: etag });
          confirmedBytes += blob.size;
          setUploadProgress({ phase: "uploading", loaded: confirmedBytes, total: file.size, percent: Math.min(99, Math.round((confirmedBytes / file.size) * 100)) });
        }
        setUploadProgress({ phase: "verifying", loaded: file.size, total: file.size, percent: 100 });
        await api("/api/assets/" + assetId + "/complete", {
          method: "POST",
          body: JSON.stringify({ upload_id: uploadId, parts }),
        });
        await removeUploadCheckpoint(assetId);
        setCheckpoints(await listUploadCheckpoints());
      }
      setUploadProgress({ phase: "complete", loaded: file.size, total: file.size, percent: 100 });
      await loadAssets();
      await loadUsage();
    } catch (e) {
      setUploadProgress((current) => (current ? { ...current, phase: "failed" } : null));
      setUploadError(errorMessage(e, "Upload failed."));
    } finally {
      resumeRef.current = null;
      setUploadBusy(false);
    }
  }

  async function discardUpload(assetId: string) {
    try {
      await api("/api/assets/" + assetId + "/upload", { method: "DELETE" });
      await removeUploadCheckpoint(assetId);
      setCheckpoints(await listUploadCheckpoints());
      await loadAssets();
    } catch (e) {
      setUploadError(errorMessage(e, "Could not discard this upload."));
    }
  }

  async function deleteAsset(id: string) {
    try {
      await api("/api/assets/" + id, { method: "DELETE" });
      await loadAssets();
      await loadUsage();
    } catch (e) {
      setUploadError(errorMessage(e, "Could not delete media."));
    }
  }

  async function showEvents(id: string) {
    if (eventsFor === id) {
      setEventsFor(null);
      return;
    }
    try {
      const result = await api("/api/jobs/" + id + "/events");
      setEvents(result.events || []);
      setEventsFor(id);
    } catch (e) {
      setJobsError(errorMessage(e, "Could not load job history."));
    }
  }

  if (!session) {
    return (
      <main className="loading">
        <span className="brand-mark">R</span>
        <span>{status}</span>
      </main>
    );
  }

  if (!session.authenticated) {
    return (
      <main className="auth-shell">
        <div className="auth-card">
          <div className="brand"><span className="brand-mark">R</span><span>REELFORGE</span></div>
          <p className="eyebrow">{session.setupRequired ? "FIRST-RUN SETUP" : "PRIVATE CREATIVE WORKSPACE"}</p>
          <h1>Make every<br /><em>frame matter.</em></h1>
          <p className="auth-copy">
            {session.setupRequired
              ? "Claim your owner password to protect this workspace. You can also set OWNER_PASSWORD in environment secrets."
              : "A focused workspace for understanding, shaping and creating video."}
          </p>
          <form onSubmit={(e) => void handleAuthSubmit(e)}>
            <label htmlFor="password">{session.setupRequired ? "Create owner password (6+ chars)" : "Owner password"}</label>
            <div className="password-field">
              <input
                id="password"
                type={showPassword ? "text" : "password"}
                autoComplete={session.setupRequired ? "new-password" : "current-password"}
                minLength={session.setupRequired ? 6 : 1}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
              <button
                className="password-toggle"
                type="button"
                onClick={() => setShowPassword((value) => !value)}
                aria-label={showPassword ? "Hide password" : "Show password"}
                aria-pressed={showPassword}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                  {showPassword ? (
                    <>
                      <path d="M3 3l18 18" />
                      <path d="M10.6 10.6a2 2 0 0 0 2.8 2.8" />
                      <path d="M9.9 5.2A10.8 10.8 0 0 1 12 5c5 0 8.5 4.2 9.5 6.5a11.8 11.8 0 0 1-3.1 4.1" />
                      <path d="M6.2 6.2A12.2 12.2 0 0 0 2.5 11.5C3.5 13.8 7 18 12 18c1 0 2-.2 2.9-.5" />
                    </>
                  ) : (
                    <>
                      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
                      <circle cx="12" cy="12" r="3" />
                    </>
                  )}
                </svg>
              </button>
            </div>
            {error && <p className="error" role="alert">{error}</p>}
            <button className="primary touch-btn" disabled={busy || !password}>
              {busy ? (session.setupRequired ? "Saving…" : "Signing in…") : session.setupRequired ? "Claim & enter studio" : "Enter studio"}
              <span>↗</span>
            </button>
          </form>
          <p className="tiny">Private access · Secure session</p>
        </div>
      </main>
    );
  }

  const navItems: { id: View; label: string; icon: string }[] = [
    { id: "create", label: "Create video", icon: "create" },
    { id: "edit", label: "Edit video", icon: "edit" },
    { id: "media", label: "My videos", icon: "library" },
  ];

  function openWorkspace(product: Product, assetId?: string) {
    if (assetId) setHandoffAssetId(assetId);
    setView(product === "WATCH" ? "watch" : product === "EDIT" ? "edit" : "create");
  }

  return (
    <main className="app-shell">
      <input
        ref={resumeInputRef}
        type="file"
        accept="video/*,audio/*,image/*"
        style={{ display: "none" }}
        onChange={(e) => {
          const file = e.target.files?.[0] || null;
          const cp = resumeRef.current;
          resumeRef.current = null;
          e.target.value = "";
          if (file && cp) void transferFile(file, cp);
        }}
      />

      <header className="topbar">
        <button className="brand brand-button" onClick={() => setView("overview")} aria-label="ReelForge overview">
          <span className="brand-mark">R</span>
          <span>REELFORGE</span>
        </button>
        <div className="top-actions">
          <span className="connection"><i /> {status}</span>
          <button className="quiet touch-btn" onClick={() => void signOut()}>Sign out</button>
        </div>
      </header>

      <div className="workspace">
        <aside className="sidebar">
          <p className="side-label">WORKSPACE</p>
          <nav aria-label="Main navigation">
            {navItems.map((item) => (
              <button
                key={item.id}
                className={view === item.id || (item.id === "media" && view === "watch") ? "nav-item active" : "nav-item"}
                onClick={() => setView(item.id)}
              >
                <span className="nav-icon"><NavigationIcon name={item.icon} /></span>
                {item.label}
                {view === item.id && <span className="nav-indicator" />}
              </button>
            ))}
          </nav>
          <div className="sidebar-bottom">
            <span className="sidebar-status"><i /> SYSTEM ONLINE</span>
            <span className="sidebar-version">REELFORGE STUDIO</span>
          </div>
        </aside>

        <div className="workspace-main">
          <div className="mobile-nav" aria-label="Main navigation">
            {navItems.map((item) => (
              <button
                key={item.id}
                className={view === item.id || (item.id === "media" && view === "watch") ? "mobile-nav-item active" : "mobile-nav-item"}
                onClick={() => setView(item.id)}
              >
                {item.label}
              </button>
            ))}
          </div>

          {uploadProgress && (
            <div className={`upload-progress ${uploadProgress.phase}`} role="status" aria-live="polite">
              <div className="upload-progress-head">
                <span className="upload-orbit"><i /></span>
                <span className="upload-progress-copy">
                  <strong>
                    {uploadProgress.phase === "preparing"
                      ? "Preparing upload"
                      : uploadProgress.phase === "uploading"
                        ? "Uploading your media"
                        : uploadProgress.phase === "waiting"
                          ? "Connection lost"
                          : uploadProgress.phase === "resuming"
                            ? "Reconnecting"
                            : uploadProgress.phase === "verifying"
                              ? "Verifying file"
                              : uploadProgress.phase === "complete"
                                ? "Upload complete"
                                : "Upload interrupted"}
                  </strong>
                  <small>
                    {uploadProgress.phase === "uploading"
                      ? `${(uploadProgress.loaded / 1024 / 1024).toFixed(1)} MB of ${(uploadProgress.total / 1024 / 1024).toFixed(1)} MB`
                      : uploadProgress.phase === "complete"
                        ? "Your file is safely stored."
                        : "Original file remains on your device."}
                  </small>
                </span>
                <strong className="upload-percent">{uploadProgress.phase === "preparing" ? "" : `${uploadProgress.percent}%`}</strong>
              </div>
              <div className="upload-meter"><span style={{ width: `${uploadProgress.percent}%` }} /></div>
            </div>
          )}
          {uploadError && <p className="error" role="alert">{uploadError}</p>}

          {view === "overview" && (
            <>
              <section className="welcome">
                <div>
                  <p className="eyebrow">YOUR CREATIVE WORKSPACE</p>
                  <h1>Bring your next<br /><em>video to life.</em></h1>
                  <p className="welcome-copy">Create from an idea, refine your footage, or pick up where you left off.</p>
                </div>
                <div className="mode-box">
                  <span className="mode-caption">WORKING MODE</span>
                  <div className="mode-picker" aria-label="Working mode">
                    {(["automatic", "guided", "manual"] as Mode[]).map((item) => (
                      <button key={item} className={mode === item ? "mode active" : "mode"} onClick={() => setMode(item)}>
                        {item}
                      </button>
                    ))}
                  </div>
                  <small>
                    {mode === "automatic"
                      ? "ReelForge handles the workflow."
                      : mode === "guided"
                        ? "Review key decisions as you go."
                        : "Stay in control of each step."}
                  </small>
                </div>
              </section>

              <div className="section-heading">
                <div>
                  <p className="eyebrow">YOUR TOOLS</p>
                  <h2>What would you like to do?</h2>
                </div>
                <span className="section-note">01 — 03</span>
              </div>

              <section className="product-grid" aria-label="ReelForge products">
                {products.map((p) => (
                  <button className="product-card" key={p.id} onClick={() => p.id === "MEDIA" ? setView("media") : openWorkspace(p.id)}>
                    <div className="card-top">
                      <span className="card-index">{p.number} / WORKSPACE</span>
                      <span className="arrow">↗</span>
                    </div>
                    <p className="eyebrow">{p.label}</p>
                    <h2>{p.id === "MEDIA" ? "LIBRARY" : p.id}</h2>
                    <h3>{p.title}</h3>
                    <p className="card-description">{p.description}</p>
                    <span className="card-link">Open workspace <span>→</span></span>
                  </button>
                ))}
              </section>

              <section className="overview-bottom">
                <div>
                  <p className="eyebrow">RECENT ACTIVITY</p>
                  <h2>Processing overview</h2>
                  <p>Check recent processing and technical details when you need them.</p>
                </div>
                <button className="secondary touch-btn" onClick={() => setView("activity")}>
                  Open activity <span>→</span>
                </button>
              </section>
              <div className="overview-jobs">
                {jobs.slice(0, 3).length === 0 ? (
                  <p className="empty-jobs">No processing activity yet.</p>
                ) : (
                  jobs.slice(0, 3).map((job) => (
                    <div className="mini-job" key={job.id}>
                      <span className="mini-job-name">{readable(job.job_type)}</span>
                      <span className={"job-status " + job.status}>{readable(job.status)}</span>
                      <span className="mini-job-time">{new Date(job.created_at).toLocaleDateString()}</span>
                    </div>
                  ))
                )}
              </div>
            </>
          )}

          {view === "watch" && (
            <WatchWorkspace mode={mode} assets={assets} initialAssetId={handoffAssetId} onRefreshJobs={() => void loadJobs()} />
          )}
          {view === "edit" && (
            <EditWorkspace mode={mode} assets={assets} initialAssetId={handoffAssetId} onRefreshJobs={() => void loadJobs()} />
          )}
          {view === "create" && (
            <CreateWorkspace mode={mode} onRefreshJobs={() => void loadJobs()} />
          )}
          {view === "media" && (
            <MediaLibrary
              assets={assets}
              checkpoints={checkpoints}
              usage={usage}
              uploadBusy={uploadBusy}
              onStartUpload={(file) => void transferFile(file)}
              onResumeCheckpoint={(cp) => {
                resumeRef.current = cp;
                resumeInputRef.current?.click();
              }}
              onDiscardCheckpoint={(id) => void discardUpload(id)}
              onOpenWatch={(id) => openWorkspace("WATCH", id)}
              onOpenEdit={(id) => openWorkspace("EDIT", id)}
              onDelete={(id) => void deleteAsset(id)}
            />
          )}
          {view === "activity" && (
            <ActivityMonitor
              jobs={jobs}
              jobsError={jobsError}
              jobBusy={jobBusy}
              simulateFailure={simulateFailure}
              events={events}
              eventsFor={eventsFor}
              usage={usage}
              onToggleSimulate={setSimulateFailure}
              onStartTest={() => void startTest()}
              onJobAction={(id, action) => void jobAction(id, action)}
              onShowEvents={(id) => void showEvents(id)}
            />
          )}

          <footer>
            <span>REELFORGE <span className="muted">· PRIVATE STUDIO</span></span>
            <span>Private media · Secure workspace</span>
          </footer>
        </div>
      </div>
    </main>
  );
}