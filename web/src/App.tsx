import { useEffect, useState, type CSSProperties, type FormEvent } from "react";
import { reelforgeConfig } from "../../reelforge.config";

type SectionId = "watch" | "edit" | "create";

const themeStyle = {\n  "--accent": reelforgeConfig.brand.accent,\n  "--accent-strong": reelforgeConfig.brand.accentStrong,\n  "--app-background": reelforgeConfig.brand.background\n} as CSSProperties;\n\nconst sectionDetails: Record<SectionId, { eyebrow: string; title: string; description: string; icon: string; note: string }> = {
  watch: {
    eyebrow: "UNDERSTAND YOUR FOOTAGE",
    title: "Every moment, understood.",
    description: "Bring in a video to build its searchable timeline, transcript and visual understanding.",
    icon: "◉",
    note: "Video analysis arrives in Phase 5."
  },
  edit: {
    eyebrow: "SHAPE THE STORY",
    title: "Make every cut count.",
    description: "Prepare captions, remove pauses, shape clips and refine a video with an approval-first workflow.",
    icon: "▤",
    note: "Video editing arrives in Phase 6."
  },
  create: {
    eyebrow: "MAKE SOMETHING FROM NOTHING",
    title: "Ideas into motion.",
    description: "Turn a simple idea into a storyboard and motion-graphics video, scene by scene.",
    icon: "✳",
    note: "Motion-graphics creation arrives in Phase 3."
  }
};

async function readJson(response: Response): Promise<Record<string, unknown>> {
  return response.json() as Promise<Record<string, unknown>>;
}

export default function App() {
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [activeSection, setActiveSection] = useState<SectionId>("watch");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [apiReady, setApiReady] = useState<boolean | null>(null);

  useEffect(() => {
    let active = true;
    Promise.all([
      fetch("/api/auth/session", { credentials: "same-origin" }).then(readJson),
      fetch("/api/health", { credentials: "same-origin" }).then((response) => response.ok)
    ]).then(([session, health]) => {
      if (!active) return;
      setAuthenticated(session.authenticated === true);
      setApiReady(health);
    }).catch(() => {
      if (!active) return;
      setAuthenticated(false);
      setApiReady(false);
    });
    return () => { active = false; };
  }, []);

  async function handleLogin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch("/api/auth/login", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password })
      });
      const result = await readJson(response);
      if (!response.ok) {
        setMessage(typeof result.error === "string" ? result.error : "Unable to sign in.");
        return;
      }
      setPassword("");
      setAuthenticated(true);
      setApiReady(true);
    } catch {
      setMessage("Could not reach ReelForge. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function handleLogout() {
    setBusy(true);
    try {
      await fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" });
    } finally {
      setAuthenticated(false);
      setPassword("");
      setBusy(false);
    }
  }

  if (authenticated === null) {
    return <main className="loading-screen"><div className="brand-mark">R</div><span className="loading-pulse">Opening your workspace…</span></main>;
  }

  if (!authenticated) {
    return (
      <main className="login-screen" style={themeStyle}>
        <div className="login-orbit orbit-one" />
        <div className="login-orbit orbit-two" />
        <section className="login-card">
          <Brand />
          <div className="login-copy">
            <span className="eyebrow">PRIVATE CREATOR WORKSPACE</span>
            <h1>Your next great<br /><span>story starts here.</span></h1>
            <p>Sign in to continue to your private ReelForge studio.</p>
          </div>
          <form onSubmit={handleLogin} className="login-form">
            <label htmlFor="owner-password">Owner password</label>
            <input
              id="owner-password"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Enter your private password"
              required
              disabled={busy}
            />
            {message && <p className="form-message" role="alert">{message}</p>}
            <button className="primary-button" type="submit" disabled={busy || !password}>
              {busy ? "Checking access…" : "Enter ReelForge"} <span aria-hidden="true">↗</span>
            </button>
          </form>
          <div className="login-foot"><span className="lock-dot" /> Owner access only <span className="foot-divider">·</span> Brilina Dev</div>
        </section>
      </main>
    );
  }

  const current = sectionDetails[activeSection];

  return (
    <main className="app-shell" style={themeStyle}>
      <aside className="sidebar">
        <Brand />
        <div className="side-label">WORKSPACE</div>
        <nav className="main-nav" aria-label="Main workspace">
          {reelforgeConfig.navigation.map((item) => (
            <button
              key={item.id}
              className={activeSection === item.id ? "nav-item active" : "nav-item"}
              onClick={() => setActiveSection(item.id as SectionId)}
              type="button"
            >
              <span className="nav-symbol">{sectionDetails[item.id as SectionId].icon}</span>
              <span>{item.label}</span>
              <span className="nav-arrow">↗</span>
            </button>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <div className="owner-chip"><span className="owner-avatar">B</span><span><strong>Workspace owner</strong><small>Private account</small></span><span className="online-dot" /></div>
          <span className="version-label">REELFORGE · FOUNDATION 01</span>
        </div>
      </aside>

      <section className="main-panel">
        <header className="topbar">
          <div className="breadcrumb"><span>STUDIO</span><span className="crumb-slash">/</span><strong>{current.title}</strong></div>
          <div className="topbar-right">
            <span className={apiReady ? "connection-status" : "connection-status offline"}><i />{apiReady ? "System connected" : "Connection needs setup"}</span>
            <button className="logout-button" onClick={handleLogout} disabled={busy} type="button">Sign out <span aria-hidden="true">↗</span></button>
          </div>
        </header>

        <div className="content-wrap">
          <div className="welcome-row">
            <div>
              <span className="eyebrow">{current.eyebrow}</span>
              <h1>{current.title}</h1>
              <p className="hero-description">{current.description}</p>
            </div>
            <div className="phase-chip"><span className="phase-dot" /> PHASE 01 <b>FOUNDATION</b></div>
          </div>

          <section className="empty-workspace">
            <div className="empty-glow" />
            <div className="empty-icon">{current.icon}</div>
            <span className="eyebrow">YOUR CANVAS IS READY</span>
            <h2>A clear space for<br />your next creation.</h2>
            <p>{current.note} This section is intentionally empty until its real processing workflow is built and tested.</p>
            <div className="empty-divider" />
            <div className="empty-meta"><span><i /> Private workspace</span><span>Built by Brilina Dev</span></div>
          </section>

          <footer className="content-footer"><span>REELFORGE <b>BY BRILINA DEV</b></span><span>One idea. One frame. Infinite possibilities.</span></footer>
        </div>
      </section>
    </main>
  );
}

function Brand() {
  return (
    <div className="brand-lockup">
      <div className="brand-mark">R</div>
      <div className="brand-words"><strong>REELFORGE</strong><span>BY BRILINA DEV</span></div>
    </div>
  );
}
