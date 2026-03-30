import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import * as d3 from "d3";

/* ─── palette & constants ─── */
const COLORS = [
  "#E8675A", "#5B8DEF", "#50C878", "#F5A623", "#B07CE8",
  "#4ECDC4", "#FF6B9D", "#95E17B", "#FFD93D", "#6C5CE7",
];
const BG = "#0D1117";
const SURFACE = "#161B22";
const BORDER = "#30363D";
const TEXT = "#E6EDF3";
const TEXT_DIM = "#8B949E";
const ACCENT = "#58A6FF";

/* ─── helpers ─── */
const uid = () => Math.random().toString(36).slice(2, 10);


function extractYear(ref) {
  const m = ref.match(/\b(19|20)\d{2}\b/);
  return m ? parseInt(m[0]) : null;
}

function extractTitle(ref) {
  // Try to extract a proper title from quotes or sentence structure
  const patterns = [
    /[""\u201c]([^""\u201d]+)[""\u201d]/, /["""]([^"""]+)["""]/, /\.\s+([^.]{15,80})\./,
  ];
  for (const p of patterns) {
    const m = ref.match(p);
    if (m) return m[1].trim();
  }
  // Strip leading "DOI: " prefix if that's all we have
  const stripped = ref.replace(/^DOI:\s*/i, "").trim();
  // If the remainder is just a DOI pattern, return it shortened
  if (/^10\.\d{4,}\/\S+$/.test(stripped)) return stripped;
  return ref.slice(0, 80).trim();
}

function extractAuthors(ref) {
  const m = ref.match(/^([A-Z][a-z]+(?:,?\s(?:and|&|,)\s[A-Z][a-z]+)*)/);
  return m ? m[1] : ref.split(".")[0]?.slice(0, 50);
}

function normalizeRef(title) {
  return title.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 40);
}

/* ─── DOI lookup via CrossRef ─── */
// CrossRef polite pool: replace with a real contact email for better rate limits
const CROSSREF_HEADERS = { "User-Agent": "RefGraph/1.0 (https://github.com/marvynbailly/RefGraph)" };

function formatCrossRefWork(msg) {
  const parts = [];
  const authorList = (msg.author || []).map(a => [a.given, a.family].filter(Boolean).join(" "));
  if (authorList.length) parts.push(authorList.join(", "));
  if (msg.title?.[0]) parts.push(`"${msg.title[0]}"`);
  if (msg["container-title"]?.[0]) parts.push(msg["container-title"][0]);
  const year = msg.published?.["date-parts"]?.[0]?.[0] || msg.created?.["date-parts"]?.[0]?.[0];
  if (year) parts.push(`(${year})`);
  if (msg.DOI) parts.push(`DOI: ${msg.DOI}`);
  return parts.join(". ");
}

async function resolveRefDOI(doi, retries = 2) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(doi)}`, {
        headers: CROSSREF_HEADERS
      });
      if (res.status === 429) {
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) return null;
      const data = await res.json();
      return formatCrossRefWork(data.message);
    } catch (e) {
      if (attempt < retries) { await new Promise(r => setTimeout(r, 500)); continue; }
      return null;
    }
  }
  return null;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function fetchRefsFromDOI(doi, onProgress) {
  try {
    const clean = doi.trim().replace(/^https?:\/\/doi\.org\//i, "").replace(/^doi:\s*/i, "");
    const res = await fetch(`https://api.crossref.org/works/${encodeURIComponent(clean)}`, {
      headers: CROSSREF_HEADERS
    });
    if (!res.ok) throw new Error(`DOI not found (${res.status})`);
    const data = await res.json();
    const msg = data.message;

    const title = msg.title?.[0] || clean;

    // Build initial refs, tracking which ones need DOI resolution
    const rawRefs = (msg.reference || []).map(r => {
      const parts = [];
      if (r.author) parts.push(r.author);
      if (r["article-title"]) parts.push(`"${r["article-title"]}"`);
      else if (r["volume-title"]) parts.push(`"${r["volume-title"]}"`);
      if (r["journal-title"]) parts.push(r["journal-title"]);
      if (r.year) parts.push(`(${r.year})`);
      else if (r["date-parts"]?.[0]?.[0]) parts.push(`(${r["date-parts"][0][0]})`);
      const hasContent = parts.length > 0;
      if (r.DOI && hasContent) parts.push(`DOI: ${r.DOI}`);
      if (!hasContent && r.unstructured) return { text: r.unstructured, needsResolve: false };
      if (!hasContent && r.DOI) return { text: r.DOI, needsResolve: true, doi: r.DOI };
      return { text: parts.join(". ") || r.unstructured || r.key || "Unknown reference", needsResolve: false };
    });

    // Resolve DOI-only references in parallel (batches of 3, with delay)
    const toResolve = rawRefs.filter(r => r.needsResolve);
    if (toResolve.length > 0) {
      const BATCH = 3;
      let resolved = 0;
      for (let i = 0; i < toResolve.length; i += BATCH) {
        onProgress?.(`Resolving references… (${resolved}/${toResolve.length})`);
        const batch = toResolve.slice(i, i + BATCH);
        const results = await Promise.all(batch.map(r => resolveRefDOI(r.doi)));
        batch.forEach((r, j) => { if (results[j]) { r.text = results[j]; resolved++; } });
        if (i + BATCH < toResolve.length) await sleep(300);
      }
    }

    const refs = rawRefs.map(r => r.text);
    const authors = (msg.author || []).map(a => [a.given, a.family].filter(Boolean).join(" ")).join(", ");
    const year = msg.published?.["date-parts"]?.[0]?.[0] || msg.created?.["date-parts"]?.[0]?.[0] || null;
    const journal = msg["container-title"]?.[0] || null;

    return { paper_title: title, references: refs, doi: clean, authors, year, journal };
  } catch (e) {
    console.error("DOI lookup error:", e);
    return null;
  }
}

/* ─── Zotero API ─── */
async function fetchZoteroCollections(userId, apiKey) {
  try {
    const res = await fetch(`https://api.zotero.org/users/${userId}/collections`, {
      headers: { "Authorization": `Bearer ${apiKey}`, "Zotero-API-Version": "3" }
    });
    if (!res.ok) throw new Error(`Zotero error (${res.status})`);
    return await res.json();
  } catch (e) {
    console.error("Zotero collections error:", e);
    return null;
  }
}

async function fetchZoteroItems(userId, apiKey, collectionKey) {
  try {
    const base = `https://api.zotero.org/users/${userId}`;
    const endpoint = collectionKey
      ? `${base}/collections/${collectionKey}/items/top?limit=100&itemType=-attachment`
      : `${base}/items/top?limit=100&itemType=-attachment`;
    const res = await fetch(endpoint, {
      headers: { "Authorization": `Bearer ${apiKey}`, "Zotero-API-Version": "3" }
    });
    if (!res.ok) throw new Error(`Zotero error (${res.status})`);
    return await res.json();
  } catch (e) {
    console.error("Zotero items error:", e);
    return null;
  }
}

function formatZoteroRef(item) {
  const d = item.data || item;
  const parts = [];
  if (d.creators?.length) {
    const names = d.creators.slice(0, 3).map(c => c.lastName || c.name || "").filter(Boolean);
    if (names.length) parts.push(names.join(", ") + (d.creators.length > 3 ? " et al." : ""));
  }
  if (d.title) parts.push(`"${d.title}"`);
  if (d.publicationTitle) parts.push(d.publicationTitle);
  if (d.date) parts.push(`(${d.date})`);
  if (d.DOI) parts.push(`DOI: ${d.DOI}`);
  return parts.join(". ") || d.title || "Unknown";
}

/* ─── Settings Modal (guided wizard) ─── */
function SettingsModal({ onClose, zoteroConfig, onSaveZotero, options, onSaveOptions }) {
  const [tab, setTab] = useState("filters");
  const alreadyConnected = !!(zoteroConfig.userId && zoteroConfig.apiKey);
  const [step, setStep] = useState(alreadyConnected ? "connected" : 1);
  const [userId, setUserId] = useState(zoteroConfig.userId || "");
  const [apiKey, setApiKey] = useState(zoteroConfig.apiKey || "");
  const [verifying, setVerifying] = useState(false);
  const [error, setError] = useState("");
  const [localOpts, setLocalOpts] = useState({ yearMin: "", yearMax: "", chargeStrength: -150, linkDistance: 80, showLabels: true, labelSize: 9, nodeSize: 1, nodeLabel: "title", hideReferences: false, ...options });

  const verify = async () => {
    setVerifying(true);
    setError("");
    try {
      const res = await fetch(`https://api.zotero.org/users/${userId.trim()}/items?limit=1`, {
        headers: { "Authorization": `Bearer ${apiKey.trim()}`, "Zotero-API-Version": "3" }
      });
      if (res.ok) {
        onSaveZotero({ userId: userId.trim(), apiKey: apiKey.trim() });
        setStep("connected");
      } else if (res.status === 403) {
        setError("Key doesn't have permission for this library. Check the key allows read access.");
      } else if (res.status === 404) {
        setError("User ID not found. Double-check the number from Step 1.");
      } else {
        setError(`Connection failed (${res.status}). Check both values and try again.`);
      }
    } catch {
      setError("Couldn't reach Zotero. Check your internet connection.");
    }
    setVerifying(false);
  };

  const disconnect = () => {
    onSaveZotero({ userId: "", apiKey: "" });
    setUserId("");
    setApiKey("");
    setStep(1);
    setError("");
  };

  const mono = { fontFamily: "'JetBrains Mono', monospace" };
  const inputStyle = {
    width: "100%", padding: "10px 12px", borderRadius: 8, border: `1px solid ${BORDER}`,
    background: BG, color: TEXT, fontSize: 14, ...mono, outline: "none", boxSizing: "border-box",
  };
  const stepBadge = (n, active) => ({
    width: 28, height: 28, borderRadius: "50%", display: "flex", alignItems: "center", justifyContent: "center",
    fontSize: 13, fontWeight: 700, ...mono, flexShrink: 0,
    background: active ? ACCENT : `${ACCENT}18`, color: active ? "#fff" : `${ACCENT}88`,
  });
  const linkBtn = {
    display: "inline-block", padding: "9px 16px", borderRadius: 8, border: "none",
    background: `linear-gradient(135deg, ${ACCENT}, #B07CE8)`, color: "#fff",
    fontSize: 12, fontWeight: 600, ...mono, cursor: "pointer", textDecoration: "none", textAlign: "center",
  };

  const applyOptions = () => { onSaveOptions(localOpts); };
  const updateOpt = (key, val) => { const next = { ...localOpts, [key]: val }; setLocalOpts(next); onSaveOptions(next); };

  const settingsTabStyle = (key) => ({
    flex: 1, padding: "9px 0", background: tab === key ? `${ACCENT}10` : "transparent",
    border: "none", borderBottom: tab === key ? `2px solid ${ACCENT}` : `2px solid transparent`,
    color: tab === key ? ACCENT : TEXT_DIM, fontSize: 11, ...mono,
    fontWeight: tab === key ? 600 : 400, cursor: "pointer", transition: "all 0.15s",
  });
  const sliderLabel = { fontSize: 11, color: TEXT_DIM, ...mono, marginBottom: 4, display: "flex", justifyContent: "space-between" };
  const sliderStyle = { width: "100%", accentColor: ACCENT, cursor: "pointer" };

  return (
    <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", zIndex: 1000, display: "flex", alignItems: "center", justifyContent: "center" }} onClick={onClose}>
      <div style={{ background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 16, width: 480, maxWidth: "90vw", boxShadow: "0 20px 60px rgba(0,0,0,0.5)", overflow: "hidden" }} onClick={e => e.stopPropagation()}>

        {/* Header */}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "20px 24px 0" }}>
          <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>Settings</h2>
          <button onClick={onClose} style={{ background: "none", border: "none", color: TEXT_DIM, cursor: "pointer", fontSize: 20 }}>×</button>
        </div>

        {/* Tabs */}
        <div style={{ display: "flex", margin: "16px 24px 0", borderBottom: `1px solid ${BORDER}` }}>
          <button onClick={() => setTab("filters")} style={settingsTabStyle("filters")}>Year Filter</button>
          <button onClick={() => setTab("graph")} style={settingsTabStyle("graph")}>Graph</button>
          <button onClick={() => setTab("zotero")} style={settingsTabStyle("zotero")}>Zotero</button>
        </div>

        <div style={{ padding: 24, maxHeight: "60vh", overflowY: "auto" }}>

          {/* ─── Year Filter Tab ─── */}
          {tab === "filters" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <p style={{ fontSize: 12, color: TEXT_DIM, ...mono, lineHeight: 1.6, margin: 0 }}>
                Filter references by publication year. Leave blank for no limit.
              </p>
              <div style={{ display: "flex", gap: 12 }}>
                <div style={{ flex: 1 }}>
                  <label style={{ fontSize: 11, color: TEXT_DIM, ...mono, marginBottom: 4, display: "block" }}>From year</label>
                  <input
                    type="number" value={localOpts.yearMin} onChange={e => updateOpt("yearMin", e.target.value)}
                    placeholder="e.g. 1990" style={inputStyle}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <label style={{ fontSize: 11, color: TEXT_DIM, ...mono, marginBottom: 4, display: "block" }}>To year</label>
                  <input
                    type="number" value={localOpts.yearMax} onChange={e => updateOpt("yearMax", e.target.value)}
                    placeholder="e.g. 2025" style={inputStyle}
                  />
                </div>
              </div>
              {(localOpts.yearMin || localOpts.yearMax) && (
                <button onClick={() => { updateOpt("yearMin", ""); updateOpt("yearMax", ""); }}
                  style={{ padding: "7px 0", borderRadius: 8, border: `1px solid ${BORDER}`, background: "transparent", color: TEXT_DIM, fontSize: 11, ...mono, cursor: "pointer" }}
                >Clear year filter</button>
              )}
            </div>
          )}

          {/* ─── Graph Tab ─── */}
          {tab === "graph" && (
            <div style={{ display: "flex", flexDirection: "column", gap: 18 }}>
              <div>
                <div style={sliderLabel}><span>Repulsion strength</span><span>{localOpts.chargeStrength}</span></div>
                <input type="range" min="-500" max="-20" step="10" value={localOpts.chargeStrength}
                  onChange={e => updateOpt("chargeStrength", Number(e.target.value))} style={sliderStyle} />
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: `${TEXT_DIM}88`, ...mono }}><span>Tight</span><span>Spread</span></div>
              </div>
              <div>
                <div style={sliderLabel}><span>Link distance</span><span>{localOpts.linkDistance}</span></div>
                <input type="range" min="20" max="250" step="5" value={localOpts.linkDistance}
                  onChange={e => updateOpt("linkDistance", Number(e.target.value))} style={sliderStyle} />
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: `${TEXT_DIM}88`, ...mono }}><span>Short</span><span>Long</span></div>
              </div>
              <div>
                <div style={sliderLabel}><span>Node size</span><span>{localOpts.nodeSize}x</span></div>
                <input type="range" min="0.5" max="3" step="0.1" value={localOpts.nodeSize}
                  onChange={e => updateOpt("nodeSize", Number(e.target.value))} style={sliderStyle} />
              </div>
              <div>
                <div style={sliderLabel}><span>Label size</span><span>{localOpts.labelSize}px</span></div>
                <input type="range" min="0" max="16" step="1" value={localOpts.labelSize}
                  onChange={e => updateOpt("labelSize", Number(e.target.value))} style={sliderStyle} />
                <div style={{ fontSize: 9, color: `${TEXT_DIM}88`, ...mono }}>Set to 0 to hide labels</div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: TEXT_DIM, ...mono, marginBottom: 6 }}>Node label content</div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {[
                    { key: "title", label: "Title" },
                    { key: "author", label: "Author" },
                    { key: "citation", label: "Citation (Author, Year)" },
                    { key: "year", label: "Year" },
                    { key: "none", label: "None" },
                  ].map(o => (
                    <button key={o.key} onClick={() => updateOpt("nodeLabel", o.key)}
                      style={{
                        padding: "5px 12px", borderRadius: 6, fontSize: 11, ...mono, cursor: "pointer",
                        border: `1px solid ${localOpts.nodeLabel === o.key ? ACCENT : BORDER}`,
                        background: localOpts.nodeLabel === o.key ? `${ACCENT}18` : "transparent",
                        color: localOpts.nodeLabel === o.key ? ACCENT : TEXT_DIM,
                        transition: "all 0.15s",
                      }}
                    >{o.label}</button>
                  ))}
                </div>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <span style={{ fontSize: 12, color: TEXT, ...mono }}>Show reference labels</span>
                <button onClick={() => updateOpt("showLabels", !localOpts.showLabels)}
                  style={{
                    width: 40, height: 22, borderRadius: 11, border: "none", cursor: "pointer", position: "relative",
                    background: localOpts.showLabels ? ACCENT : BORDER, transition: "background 0.2s",
                  }}
                >
                  <div style={{
                    width: 16, height: 16, borderRadius: "50%", background: "#fff", position: "absolute", top: 3,
                    left: localOpts.showLabels ? 21 : 3, transition: "left 0.2s",
                  }} />
                </button>
              </div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                <div>
                  <span style={{ fontSize: 12, color: TEXT, ...mono }}>Hide references</span>
                  <div style={{ fontSize: 9, color: `${TEXT_DIM}88`, ...mono, marginTop: 2 }}>Show only paper nodes</div>
                </div>
                <button onClick={() => updateOpt("hideReferences", !localOpts.hideReferences)}
                  style={{
                    width: 40, height: 22, borderRadius: 11, border: "none", cursor: "pointer", position: "relative",
                    background: localOpts.hideReferences ? ACCENT : BORDER, transition: "background 0.2s",
                  }}
                >
                  <div style={{
                    width: 16, height: 16, borderRadius: "50%", background: "#fff", position: "absolute", top: 3,
                    left: localOpts.hideReferences ? 21 : 3, transition: "left 0.2s",
                  }} />
                </button>
              </div>
              <button onClick={() => { const defaults = { chargeStrength: -150, linkDistance: 80, nodeSize: 1, labelSize: 9, showLabels: true, nodeLabel: "title", hideReferences: false }; setLocalOpts(o => ({ ...o, ...defaults })); onSaveOptions({ ...localOpts, ...defaults }); }}
                style={{ padding: "7px 0", borderRadius: 8, border: `1px solid ${BORDER}`, background: "transparent", color: TEXT_DIM, fontSize: 11, ...mono, cursor: "pointer" }}
              >Reset to defaults</button>
            </div>
          )}

          {/* ─── Zotero Tab ─── */}
          {tab === "zotero" && (
            <>
              {step === "connected" ? (
                <div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10, padding: 16, background: "#50C87815", border: `1px solid #50C87844`, borderRadius: 10, marginBottom: 20 }}>
                    <div style={{ width: 10, height: 10, borderRadius: "50%", background: "#50C878" }} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "#50C878" }}>Connected to Zotero</span>
                    <span style={{ fontSize: 11, color: TEXT_DIM, ...mono, marginLeft: "auto" }}>ID: {zoteroConfig.userId}</span>
                  </div>
                  <button onClick={disconnect}
                    style={{ width: "100%", padding: "9px 0", borderRadius: 8, border: `1px solid #E8675A44`, background: "transparent", color: "#E8675A", fontSize: 12, ...mono, cursor: "pointer" }}
                  >Disconnect</button>
                </div>
              ) : (
                <div>
                  <p style={{ fontSize: 11, color: TEXT_DIM, ...mono, lineHeight: 1.6, marginBottom: 16 }}>One-time setup, takes ~30 seconds</p>
                  <div style={{ display: "flex", alignItems: "center", gap: 0, marginBottom: 24 }}>
                    {[1, 2, 3].map((n, i) => (
                      <div key={n} style={{ display: "flex", alignItems: "center" }}>
                        <div style={stepBadge(n, step >= n)}>{step > n ? "✓" : n}</div>
                        {i < 2 && <div style={{ width: 40, height: 2, background: step > n ? ACCENT : BORDER }} />}
                      </div>
                    ))}
                  </div>

                  {step === 1 && (
                    <div>
                      <h3 style={{ margin: "0 0 8px", fontSize: 15, fontWeight: 700 }}>Find your User ID</h3>
                      <p style={{ fontSize: 12, color: TEXT_DIM, ...mono, lineHeight: 1.7, marginBottom: 16 }}>
                        Open your Zotero settings page — your User ID is the number shown under "Feeds/API".
                      </p>
                      <a href="https://www.zotero.org/settings/keys" target="_blank" rel="noopener noreferrer" style={linkBtn}>Open Zotero Settings →</a>
                      <div style={{ marginTop: 20 }}>
                        <label style={{ fontSize: 11, color: TEXT_DIM, ...mono, marginBottom: 6, display: "block" }}>Paste your User ID here</label>
                        <input value={userId} onChange={e => setUserId(e.target.value.replace(/\D/g, ""))} placeholder="e.g. 1234567" autoFocus style={inputStyle}
                          onKeyDown={e => { if (e.key === "Enter" && userId.trim()) setStep(2); }} />
                      </div>
                      <button onClick={() => setStep(2)} disabled={!userId.trim()}
                        style={{ ...linkBtn, width: "100%", marginTop: 12, opacity: userId.trim() ? 1 : 0.4, cursor: userId.trim() ? "pointer" : "not-allowed" }}>Next</button>
                    </div>
                  )}
                  {step === 2 && (
                    <div>
                      <h3 style={{ margin: "0 0 8px", fontSize: 15, fontWeight: 700 }}>Create an API Key</h3>
                      <p style={{ fontSize: 12, color: TEXT_DIM, ...mono, lineHeight: 1.7, marginBottom: 12 }}>Click below to create a new key. On the Zotero page:</p>
                      <div style={{ padding: 14, background: BG, borderRadius: 8, marginBottom: 16, lineHeight: 2, fontSize: 12, ...mono, color: TEXT }}>
                        <span style={{ color: ACCENT }}>1.</span> Give it any name (e.g. "RefGraph")<br />
                        <span style={{ color: ACCENT }}>2.</span> Under <b>Personal Library</b>, check <span style={{ color: "#50C878" }}>Allow library access</span><br />
                        <span style={{ color: ACCENT }}>3.</span> Click <b>Save Key</b><br />
                        <span style={{ color: ACCENT }}>4.</span> Copy the key shown on the next page
                      </div>
                      <a href="https://www.zotero.org/settings/keys/new" target="_blank" rel="noopener noreferrer" style={linkBtn}>Create New Key on Zotero →</a>
                      <div style={{ marginTop: 20 }}>
                        <label style={{ fontSize: 11, color: TEXT_DIM, ...mono, marginBottom: 6, display: "block" }}>Paste the API key here</label>
                        <input value={apiKey} onChange={e => setApiKey(e.target.value.trim())} placeholder="Paste key here…" autoFocus style={inputStyle}
                          onKeyDown={e => { if (e.key === "Enter" && apiKey.trim()) setStep(3); }} />
                      </div>
                      <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
                        <button onClick={() => setStep(1)} style={{ flex: "0 0 auto", padding: "9px 16px", borderRadius: 8, border: `1px solid ${BORDER}`, background: "transparent", color: TEXT_DIM, fontSize: 12, ...mono, cursor: "pointer" }}>Back</button>
                        <button onClick={() => setStep(3)} disabled={!apiKey.trim()} style={{ ...linkBtn, flex: 1, opacity: apiKey.trim() ? 1 : 0.4, cursor: apiKey.trim() ? "pointer" : "not-allowed" }}>Next</button>
                      </div>
                    </div>
                  )}
                  {step === 3 && (
                    <div>
                      <h3 style={{ margin: "0 0 8px", fontSize: 15, fontWeight: 700 }}>Verify Connection</h3>
                      <p style={{ fontSize: 12, color: TEXT_DIM, ...mono, lineHeight: 1.7, marginBottom: 16 }}>Let's make sure everything works.</p>
                      <div style={{ padding: 14, background: BG, borderRadius: 8, marginBottom: 16, display: "flex", flexDirection: "column", gap: 8 }}>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, ...mono }}><span style={{ color: TEXT_DIM }}>User ID</span><span style={{ color: TEXT }}>{userId}</span></div>
                        <div style={{ display: "flex", justifyContent: "space-between", fontSize: 12, ...mono }}><span style={{ color: TEXT_DIM }}>API Key</span><span style={{ color: TEXT }}>{apiKey.slice(0, 6)}{"•".repeat(Math.max(0, apiKey.length - 6))}</span></div>
                      </div>
                      {error && <div style={{ padding: 12, background: "#E8675A15", border: `1px solid #E8675A44`, borderRadius: 8, marginBottom: 12, fontSize: 12, color: "#E8675A", ...mono, lineHeight: 1.5 }}>{error}</div>}
                      <div style={{ display: "flex", gap: 8 }}>
                        <button onClick={() => setStep(2)} style={{ flex: "0 0 auto", padding: "9px 16px", borderRadius: 8, border: `1px solid ${BORDER}`, background: "transparent", color: TEXT_DIM, fontSize: 12, ...mono, cursor: "pointer" }}>Back</button>
                        <button onClick={verify} disabled={verifying} style={{ ...linkBtn, flex: 1, opacity: verifying ? 0.6 : 1, cursor: verifying ? "wait" : "pointer" }}>{verifying ? "Connecting…" : "Connect to Zotero"}</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/* ─── Color helpers ─── */
function hexToRgb(hex) {
  const h = hex.replace("#", "");
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}
function rgbToHex([r, g, b]) {
  return "#" + [r, g, b].map(c => Math.round(Math.min(255, Math.max(0, c))).toString(16).padStart(2, "0")).join("");
}
function blendColors(hexColors) {
  if (hexColors.length === 0) return TEXT_DIM;
  if (hexColors.length === 1) return hexColors[0];
  const rgbs = hexColors.map(hexToRgb);
  const avg = [0, 1, 2].map(i => rgbs.reduce((s, c) => s + c[i], 0) / rgbs.length);
  return rgbToHex(avg);
}
function softenColor(hex, amount = 0.45) {
  const [r, g, b] = hexToRgb(hex);
  const bg = hexToRgb(BG);
  return rgbToHex([
    r + (bg[0] - r) * amount,
    g + (bg[1] - g) * amount,
    b + (bg[2] - b) * amount,
  ]);
}

/* ─── Force Graph ─── */
function ForceGraph({ papers, onNodeClick, onNodeDblClick, options = {}, highlightFilter }) {
  const svgRef = useRef();
  const simRef = useRef();
  const [dims, setDims] = useState({ w: 800, h: 500 });
  const containerRef = useRef();

  const { nodes, links } = useMemo(() => {
    const ns = [];
    const ls = [];
    const seen = new Map();
    const paperColorMap = new Map();

    // Build lookup maps for loaded papers (by normalized title and DOI)
    const paperNorms = new Map();
    const paperDois = new Map();
    papers.forEach(p => {
      if (p.title) paperNorms.set(normalizeRef(p.title), p);
      if (p.doi) paperDois.set(p.doi.toLowerCase(), p);
    });

    // Helper: check if a reference string matches a loaded paper
    const findMatchingPaper = (refStr) => {
      const norm = normalizeRef(extractTitle(refStr));
      let match = paperNorms.get(norm);
      if (match) return match;
      const doiMatch = refStr.match(/(?:DOI:\s*|doi\.org\/)(10\.\S+)/i);
      const doi = doiMatch?.[1]?.replace(/[.,;)\]]+$/, "")?.toLowerCase();
      if (doi) match = paperDois.get(doi);
      return match || null;
    };

    // Build paper nodes first
    papers.forEach((p, pi) => {
      const pid = `paper-${p.id}`;
      const paperColor = COLORS[pi % COLORS.length];
      paperColorMap.set(p.id, paperColor);
      if (!seen.has(pid)) {
        seen.set(pid, { id: pid, label: p.title?.slice(0, 40) || p.filename, type: "paper", color: paperColor, radius: 18, paperId: p.id, fullTitle: p.title, authors: p.authors, year: p.year, journal: p.journal, doi: p.doi });
        ns.push(seen.get(pid));
      }
    });

    // Build ref nodes and links — if a ref matches a loaded paper, link paper→paper instead
    papers.forEach((p, pi) => {
      const pid = `paper-${p.id}`;
      const paperColor = COLORS[pi % COLORS.length];
      (p.refs || []).forEach(r => {
        const matchedPaper = findMatchingPaper(r);

        if (matchedPaper && matchedPaper.id !== p.id) {
          // This reference is a loaded paper — create a directed paper→paper link
          const targetPid = `paper-${matchedPaper.id}`;
          // Avoid duplicate paper→paper links
          if (!ls.some(l => l.source === pid && l.target === targetPid)) {
            ls.push({ source: pid, target: targetPid, type: "paper-paper", color: paperColor });
          }
        } else if (!matchedPaper) {
          // Normal reference node
          const norm = normalizeRef(extractTitle(r));
          const rid = `ref-${norm}`;
          if (!seen.has(rid)) {
            const refNode = { id: rid, label: extractTitle(r), type: "ref", year: extractYear(r), authors: extractAuthors(r), fullRef: r, color: softenColor(paperColor), radius: 7, paperIds: [p.id] };
            seen.set(rid, refNode);
            ns.push(refNode);
          } else {
            const existing = seen.get(rid);
            if (!existing.paperIds?.includes(p.id)) existing.paperIds?.push(p.id);
            const parentColors = existing.paperIds.map(id => paperColorMap.get(id)).filter(Boolean);
            if (parentColors.length > 1) {
              existing.color = blendColors(parentColors);
              existing.radius = 12;
            } else {
              existing.color = softenColor(parentColors[0] || TEXT_DIM);
            }
          }
          ls.push({ source: pid, target: rid, type: "paper-ref", color: paperColor });
        }
        // If matchedPaper is the same paper (self-reference), skip it
      });
    });

    // If hideReferences is on, keep only paper nodes and paper→paper links
    if (options.hideReferences) {
      const paperNodes = ns.filter(n => n.type === "paper");
      const paperLinks = ls.filter(l => l.type === "paper-paper");
      return { nodes: paperNodes, links: paperLinks };
    }

    return { nodes: ns, links: ls };
  }, [papers, options.hideReferences]);

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => {
      setDims({ w: e.contentRect.width || 800, h: e.contentRect.height || 500 });
    });
    if (containerRef.current) ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (!svgRef.current || nodes.length === 0) return;
    const svg = d3.select(svgRef.current);
    svg.selectAll("*").remove();

    const g = svg.append("g");
    const zoom = d3.zoom().scaleExtent([0.2, 5]).on("zoom", (e) => g.attr("transform", e.transform));
    svg.call(zoom);

    const nodeSc = options.nodeSize || 1;
    const sim = d3.forceSimulation(nodes)
      .force("link", d3.forceLink(links).id(d => d.id).distance(d => d.type === "paper-paper" ? (options.linkDistance || 80) * 1.5 : (options.linkDistance || 80)))
      .force("charge", d3.forceManyBody().strength(options.chargeStrength || -150))
      .force("center", d3.forceCenter(dims.w / 2, dims.h / 2))
      .force("collision", d3.forceCollide().radius(d => d.radius * nodeSc + 4));

    simRef.current = sim;

    // Arrowhead markers for all directed links
    const defs = svg.append("defs");
    // Paper→ref arrow (subtle)
    defs.append("marker")
      .attr("id", "arrow-ref")
      .attr("viewBox", "0 0 10 6").attr("refX", 10).attr("refY", 3)
      .attr("markerWidth", 6).attr("markerHeight", 4).attr("orient", "auto")
      .append("path").attr("d", "M0,0 L10,3 L0,6 Z").attr("fill", TEXT_DIM).attr("opacity", 0.3);
    // Paper→paper arrow (prominent)
    defs.append("marker")
      .attr("id", "arrow-paper")
      .attr("viewBox", "0 0 10 6").attr("refX", 10).attr("refY", 3)
      .attr("markerWidth", 8).attr("markerHeight", 6).attr("orient", "auto")
      .append("path").attr("d", "M0,0 L10,3 L0,6 Z").attr("fill", ACCENT).attr("opacity", 0.7);
    // Per-link colored arrows for paper→paper links
    links.filter(l => l.type === "paper-paper").forEach((l, i) => {
      defs.append("marker")
        .attr("id", `arrow-pp-${i}`)
        .attr("viewBox", "0 0 10 6").attr("refX", 10).attr("refY", 3)
        .attr("markerWidth", 8).attr("markerHeight", 6).attr("orient", "auto")
        .append("path").attr("d", "M0,0 L10,3 L0,6 Z").attr("fill", l.color || ACCENT).attr("opacity", 0.7);
    });

    // Track paper→paper link indices for marker IDs
    let ppIdx = 0;
    const ppIndexMap = new Map();
    links.forEach(l => { if (l.type === "paper-paper") { ppIndexMap.set(l, ppIdx++); } });

    const link = g.append("g").selectAll("line").data(links).join("line")
      .attr("stroke", d => d.type === "paper-paper" ? (d.color || ACCENT) : (d.color ? softenColor(d.color, 0.3) : BORDER))
      .attr("stroke-width", d => d.type === "paper-paper" ? 2 : 1)
      .attr("stroke-opacity", d => d.type === "paper-paper" ? 0.6 : 0.25)
      .attr("stroke-dasharray", d => d.type === "paper-paper" ? "none" : "none")
      .attr("marker-end", d => d.type === "paper-paper" ? `url(#arrow-pp-${ppIndexMap.get(d)})` : "url(#arrow-ref)");

    const node = g.append("g").selectAll("g").data(nodes).join("g").attr("cursor", "pointer");

    const hasHighlight = highlightFilter && highlightFilter.trim();
    const hlQ = hasHighlight ? highlightFilter.toLowerCase() : "";
    const isHighlighted = (d) => {
      if (!hasHighlight) return true;
      const text = `${d.label || ""} ${d.fullTitle || ""} ${d.authors || ""} ${d.fullRef || ""} ${d.year || ""}`.toLowerCase();
      return text.includes(hlQ);
    };

    node.append("circle")
      .attr("r", d => d.radius * nodeSc)
      .attr("fill", d => d.color)
      .attr("stroke", d => {
        if (hasHighlight && isHighlighted(d)) return "#FFD93D";
        return d.type === "paper" ? "#fff" : "none";
      })
      .attr("stroke-width", d => {
        if (hasHighlight && isHighlighted(d)) return 3;
        return d.type === "paper" ? 2 : 0;
      })
      .attr("opacity", d => {
        if (hasHighlight) return isHighlighted(d) ? 1 : 0.15;
        return d.type === "paper" ? 1 : 0.75;
      });

    const lblSize = options.labelSize ?? 9;
    const showLbl = options.showLabels !== false;
    const lblMode = options.nodeLabel || "title";
    if (lblMode !== "none" && lblSize > 0) {
      node.append("text")
        .text(d => {
          if (d.type === "ref" && !showLbl) return "";
          let raw = "";
          if (lblMode === "title") {
            raw = d.type === "paper" ? (d.fullTitle || d.label || "") : (d.label || "");
          } else if (lblMode === "author") {
            raw = d.authors || "";
          } else if (lblMode === "citation") {
            const a = d.authors?.split(",")[0]?.split(" ").pop() || "";
            const y = d.year || "";
            raw = a && y ? `${a}, ${y}` : a || String(y);
          } else if (lblMode === "year") {
            raw = d.year ? String(d.year) : "";
          }
          if (!raw || /^10\.\d{4,}\//.test(raw)) return "";
          const maxLen = lblMode === "citation" || lblMode === "year" ? 20 : 24;
          return raw.slice(0, maxLen) + (raw.length > maxLen ? "…" : "");
        })
        .attr("font-size", d => d.type === "paper" ? Math.max(lblSize, lblSize + 2) : lblSize)
        .attr("fill", d => hasHighlight && !isHighlighted(d) ? `${TEXT}33` : TEXT)
        .attr("dx", d => d.radius * nodeSc + 4).attr("dy", 3)
        .attr("font-family", "'JetBrains Mono', monospace")
        .attr("pointer-events", "none");
    }

    node.on("click", (e, d) => onNodeClick?.(d))
        .on("dblclick", (e, d) => { e.stopPropagation(); onNodeDblClick?.(d); });

    const drag = d3.drag()
      .on("start", (e, d) => { if (!e.active) sim.alphaTarget(0.3).restart(); d.fx = d.x; d.fy = d.y; })
      .on("drag", (e, d) => { d.fx = e.x; d.fy = e.y; })
      .on("end", (e, d) => { if (!e.active) sim.alphaTarget(0); d.fx = null; d.fy = null; });
    node.call(drag);

    sim.on("tick", () => {
      link
        .attr("x1", d => d.source.x).attr("y1", d => d.source.y)
        .attr("x2", d => {
          // Shorten line to stop at target node edge (so arrowhead sits on the circle)
          const dx = d.target.x - d.source.x, dy = d.target.y - d.source.y;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const r = (d.target.radius || 7) * nodeSc;
          return d.target.x - (dx / dist) * r;
        })
        .attr("y2", d => {
          const dx = d.target.x - d.source.x, dy = d.target.y - d.source.y;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const r = (d.target.radius || 7) * nodeSc;
          return d.target.y - (dy / dist) * r;
        });
      node.attr("transform", d => `translate(${d.x},${d.y})`);
    });

    return () => sim.stop();
  }, [nodes, links, dims, options, highlightFilter]);

  return (
    <div ref={containerRef} style={{ width: "100%", height: "100%", minHeight: 400, position: "relative", overflow: "hidden" }}>
      <svg ref={svgRef} style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", background: "transparent" }} viewBox={`0 0 ${dims.w} ${dims.h}`} />
    </div>
  );
}

/* ─── Timeline ─── */
function Timeline({ papers, onRefClick, onRefDblClick, hideReferences }) {
  const [hoveredRef, setHoveredRef] = useState(null);
  const [zoom, setZoom] = useState(1);
  const [collapsed, setCollapsed] = useState(false);
  const containerRef = useRef();
  const mono = { fontFamily: "'JetBrains Mono', monospace" };

  const { lanes, globalMin, globalMax, decades } = useMemo(() => {
    let gMin = Infinity, gMax = -Infinity;
    const lanes = papers.map((p, pi) => {
      const refs = [];
      if (!hideReferences) {
        (p.refs || []).forEach(r => {
          const y = extractYear(r);
          if (y) {
            refs.push({ year: y, title: extractTitle(r), authors: extractAuthors(r), fullRef: r });
            if (y < gMin) gMin = y;
            if (y > gMax) gMax = y;
          }
        });
      }
      if (p.year && typeof p.year === "number") {
        if (p.year < gMin) gMin = p.year;
        if (p.year > gMax) gMax = p.year;
      }
      refs.sort((a, b) => a.year - b.year);
      return { paper: p, color: COLORS[pi % COLORS.length], refs, paperYear: p.year || null };
    });

    if (gMin === Infinity) { gMin = 2000; gMax = 2025; }
    gMin = Math.floor(gMin / 5) * 5;
    gMax = Math.ceil(gMax / 5) * 5 + 2;

    const decades = [];
    const startDecade = Math.floor(gMin / 10) * 10;
    for (let d = startDecade; d <= gMax; d += 10) decades.push(d);

    return { lanes, globalMin: gMin, globalMax: gMax, decades };
  }, [papers, hideReferences]);

  // Show timeline if there are any refs OR any paper years
  const hasContent = lanes.some(l => l.refs.length > 0 || l.paperYear);
  if (!hasContent) {
    return <div style={{ color: TEXT_DIM, padding: 40, textAlign: "center", ...mono }}>No dated references or papers found yet.</div>;
  }

  const range = Math.max(globalMax - globalMin, 1);
  const yearToPct = (y) => ((y - globalMin) / range) * 100;
  const LANE_H = collapsed ? 80 : 64;
  const AXIS_H = 40;
  const LEFT_LABEL = collapsed ? 60 : 160;

  const buildRefNode = useCallback((r, lane) => ({
    type: "ref", label: r.title, authors: r.authors, year: r.year, fullRef: r.fullRef,
    color: lane.color, paperIds: [lane.paper.id],
  }), []);

  const yearTicks = useMemo(() => {
    const ticks = [];
    let step = 10;
    if (zoom >= 3) step = 5;
    if (zoom >= 8) step = 2;
    if (zoom >= 15) step = 1;
    const start = Math.floor(globalMin / step) * step;
    for (let y = start; y <= globalMax; y += step) ticks.push(y);
    return ticks;
  }, [globalMin, globalMax, zoom]);

  const scrollRef = useRef();

  const handleZoom = useCallback((newZoom) => {
    const el = scrollRef.current;
    if (!el) return;
    const scrollCenter = el.scrollLeft + el.clientWidth / 2;
    const oldWidth = el.scrollWidth;
    const centerPct = oldWidth > 0 ? scrollCenter / oldWidth : 0.5;
    setZoom(newZoom);
    requestAnimationFrame(() => {
      const newWidth = el.scrollWidth;
      el.scrollLeft = centerPct * newWidth - el.clientWidth / 2;
    });
  }, []);

  // For collapsed mode: merge all refs + paper markers into one lane
  const collapsedItems = useMemo(() => {
    if (!collapsed) return null;
    const items = [];
    lanes.forEach((lane, li) => {
      if (lane.paperYear) {
        items.push({ type: "paper", year: lane.paperYear, title: lane.paper.title, color: lane.color, lane, laneIdx: li });
      }
      lane.refs.forEach((r, ri) => {
        items.push({ type: "ref", year: r.year, ref: r, color: lane.color, lane, laneIdx: li, refIdx: ri });
      });
    });
    items.sort((a, b) => a.year - b.year);
    return items;
  }, [collapsed, lanes]);

  const renderYearAxis = (position) => (
    <div style={{ position: "relative", height: AXIS_H, [position === "top" ? "borderBottom" : "borderTop"]: `1px solid ${BORDER}` }}>
      {yearTicks.map(d => {
        const pct = yearToPct(d);
        const isMajor = d % 10 === 0;
        return (
          <div key={d} style={{ position: "absolute", left: `${pct}%`, [position === "top" ? "bottom" : "top"]: 0, transform: "translateX(-50%)" }}>
            {position === "top" && <div style={{ color: isMajor ? TEXT_DIM : `${TEXT_DIM}66`, fontSize: isMajor ? 11 : 9, ...mono, marginBottom: 6, whiteSpace: "nowrap" }}>{d}</div>}
            <div style={{ width: 1, height: isMajor ? 8 : 5, background: isMajor ? TEXT_DIM : `${TEXT_DIM}44`, margin: "0 auto" }} />
            {position === "bottom" && <div style={{ color: isMajor ? TEXT_DIM : `${TEXT_DIM}66`, fontSize: isMajor ? 11 : 9, ...mono, marginTop: 6, whiteSpace: "nowrap" }}>{d}</div>}
          </div>
        );
      })}
    </div>
  );

  const renderRefNotch = (r, ri, li, lane, laneColor) => {
    const pct = yearToPct(r.year);
    const hoverKey = `${li}-${ri}`;
    const isHovered = hoveredRef === hoverKey;
    return (
      <div key={`${li}-${ri}`}
        onMouseEnter={() => setHoveredRef(hoverKey)}
        onMouseLeave={() => setHoveredRef(null)}
        onClick={(e) => { e.stopPropagation(); onRefClick?.(buildRefNode(r, lane)); }}
        onDoubleClick={(e) => { e.stopPropagation(); onRefDblClick?.(buildRefNode(r, lane)); }}
        style={{
          position: "absolute", left: `${pct}%`, top: "50%",
          transform: "translate(-50%, -50%)",
          cursor: "pointer", zIndex: isHovered ? 10 : 1,
          padding: "0 4px",
        }}
      >
        <div style={{
          width: 2, height: isHovered ? 28 : 18,
          background: laneColor, borderRadius: 1,
          opacity: isHovered ? 1 : 0.7,
          transition: "height 0.12s, opacity 0.12s",
          margin: "0 auto",
        }} />
        <div style={{
          position: "absolute", left: "50%", top: "50%",
          transform: "translate(-50%, -50%)",
          width: isHovered ? 8 : 5, height: isHovered ? 8 : 5,
          borderRadius: "50%", background: laneColor,
          border: `1.5px solid ${SURFACE}`,
          transition: "all 0.12s",
        }} />
        {isHovered && (
          <div style={{
            position: "absolute", bottom: "calc(50% + 20px)", left: "50%", transform: "translateX(-50%)",
            background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 8,
            padding: "8px 10px", whiteSpace: "nowrap", zIndex: 20,
            boxShadow: "0 8px 24px rgba(0,0,0,0.4)", maxWidth: 280,
          }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: TEXT, marginBottom: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 260 }}>
              {r.title}
            </div>
            <div style={{ fontSize: 10, color: TEXT_DIM, ...mono }}>
              {r.authors?.slice(0, 40)} ({r.year})
            </div>
            <div style={{ fontSize: 9, color: ACCENT, ...mono, marginTop: 3 }}>Click for details</div>
          </div>
        )}
      </div>
    );
  };

  const tlBtnStyle = (active) => ({
    height: 26, borderRadius: 6, border: `1px solid ${active ? ACCENT : BORDER}`,
    background: active ? `${ACCENT}18` : SURFACE,
    color: active ? ACCENT : TEXT_DIM, fontSize: 10, ...mono,
    cursor: "pointer", padding: "0 8px", transition: "all 0.15s",
  });

  return (
    <div ref={containerRef} style={{ overflow: "hidden", height: "100%", position: "relative", display: "flex", flexDirection: "column" }}>
      {/* Controls */}
      <div style={{ position: "absolute", top: 12, right: 16, display: "flex", alignItems: "center", gap: 6, zIndex: 20 }}>
        <button onClick={() => setCollapsed(c => !c)} style={tlBtnStyle(collapsed)}>
          {collapsed ? "Expand" : "Collapse"}
        </button>
        <span style={{ width: 1, height: 16, background: BORDER }} />
        <span style={{ fontSize: 10, color: TEXT_DIM, ...mono }}>{Math.round(zoom * 100)}%</span>
        <button onClick={() => handleZoom(Math.min(20, zoom * 1.4))}
          style={{ width: 26, height: 26, borderRadius: 6, border: `1px solid ${BORDER}`, background: SURFACE, color: TEXT, fontSize: 14, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>+</button>
        <button onClick={() => handleZoom(Math.max(1, zoom / 1.4))}
          style={{ width: 26, height: 26, borderRadius: 6, border: `1px solid ${BORDER}`, background: SURFACE, color: TEXT, fontSize: 14, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>−</button>
        {zoom > 1.05 && (
          <button onClick={() => { setZoom(1); if (scrollRef.current) scrollRef.current.scrollLeft = 0; }}
            style={{ height: 26, borderRadius: 6, border: `1px solid ${BORDER}`, background: SURFACE, color: TEXT_DIM, fontSize: 10, ...mono, cursor: "pointer", padding: "0 8px" }}>Reset</button>
        )}
      </div>

      {/* Scrollable area */}
      <div
        ref={scrollRef}
        style={{ flex: 1, overflowX: "auto", overflowY: "auto", padding: "20px 0" }}
        onWheel={(e) => {
          if (e.ctrlKey || e.metaKey) {
            e.preventDefault();
            const delta = e.deltaY > 0 ? -0.15 : 0.15;
            handleZoom(Math.min(20, Math.max(1, zoom + delta * zoom)));
          }
        }}
      >
        <div style={{ display: "flex", minWidth: "100%" }}>
          {/* Fixed left labels column */}
          <div style={{ width: LEFT_LABEL, flexShrink: 0, paddingTop: AXIS_H }}>
            {collapsed ? (
              <div style={{ height: LANE_H, display: "flex", alignItems: "center", paddingRight: 12, paddingLeft: 8 }}>
                <div style={{ fontSize: 10, color: TEXT_DIM, ...mono }}>All</div>
              </div>
            ) : (
              lanes.map((lane) => (
                <div key={lane.paper.id} style={{ height: LANE_H, display: "flex", alignItems: "center", paddingRight: 12 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                    <div style={{ width: 8, height: 8, borderRadius: "50%", background: lane.color, flexShrink: 0 }} />
                    <div style={{ fontSize: 11, fontWeight: 600, color: TEXT, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: 1.3 }}
                      title={lane.paper.title}
                    >
                      {lane.paper.title?.slice(0, 22)}{lane.paper.title?.length > 22 ? "…" : ""}
                    </div>
                  </div>
                </div>
              ))
            )}
          </div>

          {/* Timeline content */}
          <div style={{ flex: 1, minWidth: `${zoom * 100}%`, position: "relative" }}>
            {renderYearAxis("top")}

            {collapsed ? (
              /* ─── Collapsed: single lane with everything ─── */
              <div style={{ position: "relative", height: LANE_H, borderBottom: `1px solid ${BORDER}08` }}>
                <div style={{ position: "absolute", left: 0, right: 0, top: "50%", height: 2, background: `${BORDER}40` }} />
                {decades.map(d => (
                  <div key={d} style={{ position: "absolute", left: `${yearToPct(d)}%`, top: 0, bottom: 0, width: 1, background: `${BORDER}30` }} />
                ))}
                {collapsedItems.map((item, idx) => {
                  if (item.type === "paper") {
                    return (
                      <div key={`p-${idx}`} style={{
                        position: "absolute", left: `${yearToPct(item.year)}%`, top: "50%",
                        transform: "translate(-50%, -50%)",
                        width: 14, height: 14, borderRadius: 3, background: item.color, border: `2px solid ${SURFACE}`,
                        zIndex: 2, cursor: "default",
                      }} title={`${item.title} (${item.year})`} />
                    );
                  }
                  return renderRefNotch(item.ref, item.refIdx, item.laneIdx, item.lane, item.color);
                })}
              </div>
            ) : (
              /* ─── Expanded: one lane per paper ─── */
              lanes.map((lane, li) => (
                <div key={lane.paper.id} style={{ position: "relative", height: LANE_H, borderBottom: `1px solid ${BORDER}08` }}>
                  <div style={{ position: "absolute", left: 0, right: 0, top: "50%", height: 2, background: `${lane.color}25` }} />
                  {decades.map(d => (
                    <div key={d} style={{ position: "absolute", left: `${yearToPct(d)}%`, top: 0, bottom: 0, width: 1, background: `${BORDER}30` }} />
                  ))}
                  {lane.paperYear && (
                    <div style={{
                      position: "absolute", left: `${yearToPct(lane.paperYear)}%`, top: "50%",
                      transform: "translate(-50%, -50%)",
                      width: 14, height: 14, borderRadius: 3, background: lane.color, border: `2px solid ${SURFACE}`,
                      zIndex: 2, cursor: "default",
                    }} title={`${lane.paper.title} (${lane.paperYear})`} />
                  )}
                  {lane.refs.map((r, ri) => renderRefNotch(r, ri, li, lane, lane.color))}
                </div>
              ))
            )}

            {!collapsed && lanes.length > 4 && renderYearAxis("bottom")}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ─── Overlap Panel ─── */
function OverlapPanel({ papers }) {
  const overlaps = useMemo(() => {
    if (papers.length < 2) return [];
    const refMap = new Map();
    papers.forEach((p, pi) => {
      (p.refs || []).forEach(r => {
        const norm = normalizeRef(extractTitle(r));
        if (!refMap.has(norm)) refMap.set(norm, { title: extractTitle(r), year: extractYear(r), authors: extractAuthors(r), fullRef: r, papers: [] });
        const entry = refMap.get(norm);
        if (!entry.papers.find(x => x.id === p.id)) entry.papers.push({ id: p.id, title: p.title || p.filename, color: COLORS[pi % COLORS.length] });
      });
    });
    return [...refMap.values()].filter(x => x.papers.length > 1).sort((a, b) => b.papers.length - a.papers.length);
  }, [papers]);

  if (papers.length < 2) return <div style={{ color: TEXT_DIM, padding: 40, textAlign: "center", fontFamily: "'JetBrains Mono', monospace" }}>Upload 2+ papers to see overlapping references.</div>;
  if (overlaps.length === 0) return <div style={{ color: TEXT_DIM, padding: 40, textAlign: "center", fontFamily: "'JetBrains Mono', monospace" }}>No overlapping references found between papers.</div>;

  return (
    <div style={{ padding: 16, display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ color: ACCENT, fontFamily: "'JetBrains Mono', monospace", fontSize: 13, fontWeight: 600, marginBottom: 4 }}>
        {overlaps.length} shared reference{overlaps.length > 1 ? "s" : ""} found
      </div>
      {overlaps.map((o, i) => (
        <div key={i} style={{ background: `${ACCENT}08`, border: `1px solid ${BORDER}`, borderRadius: 8, padding: 14 }}>
          <div style={{ color: TEXT, fontSize: 13, fontWeight: 600, marginBottom: 6 }}>{o.title}</div>
          <div style={{ color: TEXT_DIM, fontSize: 11, fontFamily: "'JetBrains Mono', monospace", marginBottom: 8 }}>
            {o.authors} {o.year && `(${o.year})`}
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {o.papers.map(p => (
              <span key={p.id} style={{ fontSize: 10, padding: "2px 8px", borderRadius: 20, background: `${p.color}22`, color: p.color, border: `1px solid ${p.color}44`, fontFamily: "'JetBrains Mono', monospace" }}>
                {p.title?.slice(0, 30)}
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

/* ─── Node Detail ─── */
function NodeDetail({ node, onClose, onExplore, papers }) {
  const [refSearch, setRefSearch] = useState("");
  if (!node) return null;
  const mono = { fontFamily: "'JetBrains Mono', monospace" };
  const fieldLabel = { fontSize: 9, color: TEXT_DIM, ...mono, textTransform: "uppercase", letterSpacing: 1, marginBottom: 2 };

  // For paper nodes, find references
  const paperRefs = node.type === "paper" && papers
    ? (papers.find(p => p.id === node.paperId)?.refs || [])
    : [];
  const filteredRefs = paperRefs.filter(r =>
    !refSearch.trim() || r.toLowerCase().includes(refSearch.toLowerCase())
  );

  return (
    <div style={{ position: "absolute", top: 16, right: 16, width: 340, maxHeight: "calc(100% - 32px)", background: SURFACE, border: `1px solid ${BORDER}`, borderRadius: 12, padding: 20, zIndex: 100, boxShadow: "0 12px 40px rgba(0,0,0,0.5)", display: "flex", flexDirection: "column", overflow: "hidden" }}>
      <div style={{ flexShrink: 0 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "start", marginBottom: 12 }}>
          <span style={{ fontSize: 10, padding: "2px 8px", borderRadius: 20, background: `${node.color}22`, color: node.color, ...mono, textTransform: "uppercase", letterSpacing: 1 }}>
            {node.type}
          </span>
          <button onClick={onClose} style={{ background: "none", border: "none", color: TEXT_DIM, cursor: "pointer", fontSize: 18 }}>×</button>
        </div>

        <div style={{ color: TEXT, fontSize: 14, fontWeight: 600, marginBottom: 10, lineHeight: 1.4 }}>
          {node.type === "paper" ? node.fullTitle || node.label : node.label}
        </div>

        {node.authors && (
          <div style={{ marginBottom: 8 }}>
            <div style={fieldLabel}>Authors</div>
            <div style={{ fontSize: 12, color: TEXT_DIM, lineHeight: 1.5 }}>{node.authors}</div>
          </div>
        )}

        {node.year && (
          <div style={{ marginBottom: 8 }}>
            <div style={fieldLabel}>Published</div>
            <div style={{ fontSize: 12, color: ACCENT, ...mono }}>{node.year}</div>
          </div>
        )}

        {node.journal && (
          <div style={{ marginBottom: 8 }}>
            <div style={fieldLabel}>Journal</div>
            <div style={{ fontSize: 12, color: TEXT, fontStyle: "italic" }}>{node.journal}</div>
          </div>
        )}

        {node.doi && (
          <div style={{ marginBottom: 8 }}>
            <div style={fieldLabel}>DOI</div>
            <a href={`https://doi.org/${node.doi}`} target="_blank" rel="noopener noreferrer"
              style={{ fontSize: 12, color: ACCENT, ...mono, textDecoration: "none", wordBreak: "break-all" }}
              onMouseEnter={e => e.target.style.textDecoration = "underline"}
              onMouseLeave={e => e.target.style.textDecoration = "none"}
            >{node.doi}</a>
          </div>
        )}

        {node.fullRef && (
          <div style={{ color: TEXT_DIM, fontSize: 11, marginTop: 4, padding: 10, background: BG, borderRadius: 6, lineHeight: 1.5, ...mono, wordBreak: "break-word" }}>
            {node.fullRef}
          </div>
        )}

        {node.paperIds?.length > 1 && (
          <div style={{ marginTop: 12, color: "#FFD93D", fontSize: 11, ...mono }}>
            ★ Shared across {node.paperIds.length} papers
          </div>
        )}

        {node.type === "ref" && onExplore && (
          <button onClick={() => onExplore(node)}
            style={{
              width: "100%", marginTop: 14, padding: "9px 0", borderRadius: 8, border: "none",
              background: `linear-gradient(135deg, ${ACCENT}, #B07CE8)`, color: "#fff",
              fontSize: 12, fontWeight: 600, ...mono, cursor: "pointer",
            }}
          >Explore as Paper</button>
        )}
      </div>

      {/* Searchable references list for paper nodes */}
      {node.type === "paper" && paperRefs.length > 0 && (
        <div style={{ marginTop: 14, borderTop: `1px solid ${BORDER}`, paddingTop: 12, flexShrink: 0, display: "flex", flexDirection: "column", minHeight: 0, flex: 1, overflow: "hidden" }}>
          <div style={fieldLabel}>References ({filteredRefs.length}{refSearch ? ` / ${paperRefs.length}` : ""})</div>
          <input
            value={refSearch} onChange={e => setRefSearch(e.target.value)}
            placeholder="Search references…"
            style={{
              width: "100%", padding: 7, borderRadius: 6, border: `1px solid ${BORDER}`,
              background: BG, color: TEXT, fontSize: 11, ...mono,
              outline: "none", boxSizing: "border-box", marginTop: 6, marginBottom: 8,
            }}
            onFocus={e => e.target.style.borderColor = ACCENT}
            onBlur={e => e.target.style.borderColor = BORDER}
          />
          <div style={{ overflowY: "auto", flex: 1 }}>
            {filteredRefs.map((r, i) => (
              <div key={i} style={{ padding: "6px 8px", marginBottom: 3, background: BG, borderRadius: 4, fontSize: 10, color: TEXT_DIM, lineHeight: 1.5, ...mono, wordBreak: "break-word", borderLeft: `2px solid ${node.color}44` }}>
                {r}
              </div>
            ))}
            {filteredRefs.length === 0 && refSearch && (
              <div style={{ fontSize: 11, color: TEXT_DIM, ...mono, textAlign: "center", padding: 12 }}>No matches</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

/* ─── Family Tree ─── */
function FamilyTree({ papers, onNodeClick, onNodeDblClick }) {
  const svgRef = useRef();
  const containerRef = useRef();
  const [dims, setDims] = useState({ w: 800, h: 500 });
  const mono = { fontFamily: "'JetBrains Mono', monospace" };

  useEffect(() => {
    const ro = new ResizeObserver(([e]) => {
      setDims({ w: e.contentRect.width || 800, h: e.contentRect.height || 500 });
    });
    if (containerRef.current) ro.observe(containerRef.current);
    return () => ro.disconnect();
  }, []);

  // Build tree: each paper is a parent, its references are children.
  // If a reference is itself a loaded paper, it gets expanded with its own children.
  const treeData = useMemo(() => {
    if (papers.length === 0) return null;

    // Lookup: ref string → loaded paper (by normalized title or DOI)
    const paperNorms = new Map();
    const paperDois = new Map();
    papers.forEach(p => {
      if (p.title) paperNorms.set(normalizeRef(p.title), p);
      if (p.doi) paperDois.set(p.doi.toLowerCase(), p);
    });

    const findPaperForRef = (refStr) => {
      const norm = normalizeRef(extractTitle(refStr));
      let match = paperNorms.get(norm);
      if (match) return match;
      const doiMatch = refStr.match(/(?:DOI:\s*|doi\.org\/)(10\.\S+)/i);
      const doi = doiMatch?.[1]?.replace(/[.,;)\]]+$/, "")?.toLowerCase();
      if (doi) match = paperDois.get(doi);
      return match || null;
    };

    // Track which papers are cited by another loaded paper (i.e. appear as a ref)
    const citedByOther = new Set();
    papers.forEach(p => {
      (p.refs || []).forEach(r => {
        const match = findPaperForRef(r);
        if (match && match.id !== p.id) citedByOther.add(match.id);
      });
    });

    // Recursively build a paper node with its ref children
    const buildPaperNode = (p, visited) => {
      const pi = papers.indexOf(p);
      const color = COLORS[pi % COLORS.length];
      const refChildren = (p.refs || []).map(r => {
        const matchedPaper = findPaperForRef(r);
        if (matchedPaper && matchedPaper.id !== p.id && !visited.has(matchedPaper.id)) {
          // This ref is a loaded paper — expand it recursively
          visited.add(matchedPaper.id);
          return buildPaperNode(matchedPaper, visited);
        }
        if (matchedPaper && matchedPaper.id === p.id) return null; // self-cite, skip
        if (matchedPaper && visited.has(matchedPaper.id)) {
          // Already visited (cycle) — show as leaf with indicator
          const mpi = papers.indexOf(matchedPaper);
          return {
            nodeType: "paper", id: matchedPaper.id, paperId: matchedPaper.id,
            name: matchedPaper.title?.slice(0, 40) || "Untitled",
            fullTitle: matchedPaper.title, authors: matchedPaper.authors,
            year: matchedPaper.year, doi: matchedPaper.doi, journal: matchedPaper.journal,
            color: COLORS[mpi % COLORS.length], cycleRef: true,
          };
        }
        // Normal unloaded reference — leaf node
        return {
          nodeType: "ref", id: `ref-${normalizeRef(extractTitle(r))}`,
          name: extractTitle(r), fullTitle: extractTitle(r),
          authors: extractAuthors(r), year: extractYear(r),
          fullRef: r, color: softenColor(color),
        };
      }).filter(Boolean);

      return {
        nodeType: "paper", id: p.id, paperId: p.id,
        name: p.title?.slice(0, 40) || p.filename || "Untitled",
        fullTitle: p.title, authors: p.authors, year: p.year,
        journal: p.journal, doi: p.doi,
        color, refCount: (p.refs || []).length,
        children: refChildren.length > 0 ? refChildren : undefined,
      };
    };

    // Root papers = papers not cited by any other loaded paper
    const roots = papers.filter(p => !citedByOther.has(p.id));
    const rootList = roots.length > 0 ? roots : [papers[0]];

    const visited = new Set();
    const rootNodes = rootList.map(p => {
      visited.add(p.id);
      return buildPaperNode(p, visited);
    }).filter(Boolean);

    if (rootNodes.length === 1) return rootNodes[0];
    return { nodeType: "virtual", id: "__root__", name: "Papers", color: TEXT_DIM, virtual: true, children: rootNodes };
  }, [papers]);

  useEffect(() => {
    if (!svgRef.current || !treeData) return;
    const svg = d3.select(svgRef.current);
    svg.selectAll("*").remove();

    const g = svg.append("g");
    const zoomBehavior = d3.zoom().scaleExtent([0.1, 5]).on("zoom", (e) => g.attr("transform", e.transform));
    svg.call(zoomBehavior);

    const margin = { top: 40, right: 160, bottom: 40, left: 60 };
    const height = dims.h - margin.top - margin.bottom;

    const root = d3.hierarchy(treeData);
    const nodeCount = root.descendants().length;
    const treeHeight = Math.max(height, nodeCount * 22);
    const treeWidth = Math.max(dims.w - margin.left - margin.right, (root.height + 1) * 240);

    const treeLayout = d3.tree().size([treeHeight, treeWidth]).separation((a, b) => a.parent === b.parent ? 1 : 1.2);
    treeLayout(root);

    const gInner = g.append("g").attr("transform", `translate(${margin.left},${margin.top})`);

    // Curved links
    gInner.selectAll("path.link")
      .data(root.links())
      .join("path")
      .attr("class", "link")
      .attr("d", d => {
        return `M${d.source.y},${d.source.x}
                C${(d.source.y + d.target.y) / 2},${d.source.x}
                 ${(d.source.y + d.target.y) / 2},${d.target.x}
                 ${d.target.y},${d.target.x}`;
      })
      .attr("fill", "none")
      .attr("stroke", d => d.target.data.nodeType === "paper" ? (d.source.data.color || BORDER) : `${d.source.data.color || BORDER}55`)
      .attr("stroke-width", d => d.target.data.nodeType === "paper" ? 2 : 1)
      .attr("stroke-opacity", d => d.target.data.nodeType === "paper" ? 0.5 : 0.25);

    // Arrowheads
    const defs = svg.append("defs");
    root.links().forEach((link, i) => {
      defs.append("marker")
        .attr("id", `tree-arrow-${i}`)
        .attr("viewBox", "0 0 10 6").attr("refX", 10).attr("refY", 3)
        .attr("markerWidth", 6).attr("markerHeight", 4).attr("orient", "auto")
        .append("path").attr("d", "M0,0 L10,3 L0,6 Z")
        .attr("fill", link.source.data.color || BORDER)
        .attr("opacity", link.target.data.nodeType === "paper" ? 0.6 : 0.3);
    });
    gInner.selectAll("path.link").attr("marker-end", (d, i) => `url(#tree-arrow-${i})`);

    // Nodes
    const nodeG = gInner.selectAll("g.node")
      .data(root.descendants())
      .join("g")
      .attr("class", "node")
      .attr("transform", d => `translate(${d.y},${d.x})`)
      .attr("cursor", "pointer");

    // Circles — papers are bigger, refs are smaller
    nodeG.append("circle")
      .attr("r", d => {
        if (d.data.virtual) return 5;
        return d.data.nodeType === "paper" ? 10 : 4;
      })
      .attr("fill", d => d.data.color || TEXT_DIM)
      .attr("stroke", d => {
        if (d.data.virtual) return "none";
        if (d.data.cycleRef) return "#FFD93D";
        return d.data.nodeType === "paper" ? "#fff" : "none";
      })
      .attr("stroke-width", d => d.data.cycleRef ? 2 : (d.data.nodeType === "paper" ? 2 : 0))
      .attr("stroke-dasharray", d => d.data.cycleRef ? "2,2" : "none")
      .attr("opacity", d => d.data.virtual ? 0.3 : (d.data.nodeType === "paper" ? 1 : 0.7));

    // Labels
    nodeG.append("text")
      .text(d => {
        if (d.data.virtual) return "";
        const name = d.data.name || "";
        const max = d.data.nodeType === "paper" ? 36 : 28;
        return name.length > max ? name.slice(0, max) + "…" : name;
      })
      .attr("dy", 4)
      .attr("dx", d => {
        if (d.data.virtual) return 10;
        return d.data.nodeType === "paper" ? 16 : 8;
      })
      .attr("text-anchor", "start")
      .attr("font-size", d => d.data.nodeType === "paper" ? 11 : 9)
      .attr("font-weight", d => d.data.nodeType === "paper" ? 600 : 400)
      .attr("font-family", "'JetBrains Mono', monospace")
      .attr("fill", d => d.data.nodeType === "paper" ? TEXT : TEXT_DIM)
      .attr("pointer-events", "none");

    // Year next to label for papers
    nodeG.filter(d => d.data.year && !d.data.virtual)
      .append("text")
      .text(d => `(${d.data.year})`)
      .attr("dy", d => d.data.nodeType === "paper" ? 16 : 12)
      .attr("dx", d => d.data.nodeType === "paper" ? 16 : 8)
      .attr("text-anchor", "start")
      .attr("font-size", 8)
      .attr("font-family", "'JetBrains Mono', monospace")
      .attr("fill", TEXT_DIM)
      .attr("pointer-events", "none");

    // Click + dblclick
    nodeG.on("click", (e, d) => {
      if (d.data.virtual) return;
      if (d.data.nodeType === "paper") {
        const pi = papers.findIndex(p => p.id === d.data.id);
        if (pi === -1) return;
        const p = papers[pi];
        onNodeClick?.({
          id: `paper-${p.id}`, type: "paper", label: p.title?.slice(0, 40) || p.filename,
          fullTitle: p.title, authors: p.authors, year: p.year, journal: p.journal,
          doi: p.doi, color: COLORS[pi % COLORS.length], radius: 18, paperId: p.id,
        });
      } else {
        // Ref node
        onNodeClick?.({
          type: "ref", label: d.data.name, authors: d.data.authors, year: d.data.year,
          fullRef: d.data.fullRef, color: d.data.color, paperIds: [],
        });
      }
    }).on("dblclick", (e, d) => {
      if (d.data.virtual || d.data.nodeType !== "ref") return;
      e.stopPropagation();
      onNodeDblClick?.({
        type: "ref", label: d.data.name, authors: d.data.authors, year: d.data.year,
        fullRef: d.data.fullRef, color: d.data.color, paperIds: [],
      });
    });

    // Auto-fit
    const bounds = gInner.node().getBBox();
    if (bounds.width > 0 && bounds.height > 0) {
      const pad = 40;
      const scale = Math.min(
        dims.w / (bounds.width + pad * 2),
        dims.h / (bounds.height + pad * 2),
        1.5
      );
      const tx = dims.w / 2 - (bounds.x + bounds.width / 2) * scale;
      const ty = dims.h / 2 - (bounds.y + bounds.height / 2) * scale;
      svg.call(zoomBehavior.transform, d3.zoomIdentity.translate(tx, ty).scale(scale));
    }
  }, [treeData, dims, papers, onNodeClick, onNodeDblClick]);

  if (papers.length === 0) {
    return <div style={{ color: TEXT_DIM, padding: 40, textAlign: "center", ...mono }}>Add papers to see the citation tree.</div>;
  }

  return (
    <div ref={containerRef} style={{ width: "100%", height: "100%", minHeight: 400, position: "relative", overflow: "hidden" }}>
      <svg ref={svgRef} style={{ position: "absolute", top: 0, left: 0, width: "100%", height: "100%", background: "transparent" }} viewBox={`0 0 ${dims.w} ${dims.h}`} />
      <div style={{ position: "absolute", bottom: 16, left: 16, display: "flex", gap: 16, fontSize: 10, fontFamily: "'JetBrains Mono', monospace", color: TEXT_DIM }}>
        <span><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: ACCENT, border: "2px solid #fff", marginRight: 4, verticalAlign: "middle" }} />Paper</span>
        <span><span style={{ display: "inline-block", width: 6, height: 6, borderRadius: "50%", background: softenColor(ACCENT), marginRight: 4, verticalAlign: "middle" }} />Reference</span>
        <span style={{ color: TEXT_DIM }}>Double-click ref to explore</span>
      </div>
    </div>
  );
}

/* ─── Main App ─── */
export default function ReferenceExplorer() {
  const [papers, setPapers] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadingMsg, setLoadingMsg] = useState("");
  const [view, setView] = useState("graph");
  const [selectedNode, setSelectedNode] = useState(null);
  const [inputMode, setInputMode] = useState("doi"); // "doi" | "zotero"
  const [doiInput, setDoiInput] = useState("");
  const [doiError, setDoiError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [selectedPaper, setSelectedPaper] = useState(null);
  const [options, setOptions] = useState(() => {
    try { const s = localStorage.getItem("refgraph_options"); return s ? JSON.parse(s) : {}; }
    catch { return {}; }
  });
  const saveOptions = useCallback((o) => { setOptions(o); localStorage.setItem("refgraph_options", JSON.stringify(o)); }, []);
  const [zoteroConfig, setZoteroConfig] = useState(() => {
    try { const s = localStorage.getItem("refgraph_zotero"); return s ? JSON.parse(s) : { userId: "", apiKey: "" }; }
    catch { return { userId: "", apiKey: "" }; }
  });
  const [zoteroCollections, setZoteroCollections] = useState([]);
  const [zoteroItems, setZoteroItems] = useState([]);
  const [zoteroSelectedCol, setZoteroSelectedCol] = useState(null);
  const [zoteroLoading, setZoteroLoading] = useState(false);
  const [zoteroError, setZoteroError] = useState("");
  const [zoteroSearch, setZoteroSearch] = useState("");
  const [listSearch, setListSearch] = useState("");
  const [paperSearch, setPaperSearch] = useState("");
  const [graphSearch, setGraphSearch] = useState("");
  const [sidebarWidth, setSidebarWidth] = useState(300);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const sidebarDragRef = useRef(null);

  // Check if a paper already exists by DOI or normalized title
  const isDuplicate = useCallback((title, doi) => {
    const normTitle = title ? normalizeRef(title) : null;
    return papers.some(p => {
      if (doi && p.doi && doi.toLowerCase() === p.doi.toLowerCase()) return true;
      if (normTitle && p.title && normalizeRef(p.title) === normTitle) return true;
      return false;
    });
  }, [papers]);

  const handleDOI = useCallback(async (doiStr) => {
    const dois = doiStr.split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
    if (dois.length === 0) return;
    setDoiError("");

    for (const doi of dois) {
      const cleanDoi = doi.replace(/^https?:\/\/doi\.org\//i, "").replace(/^doi:\s*/i, "");
      if (isDuplicate(null, cleanDoi)) {
        setDoiError(`DOI ${cleanDoi} is already added.`);
        continue;
      }
      setLoading(true);
      setLoadingMsg(`Looking up ${doi}…`);

      const result = await fetchRefsFromDOI(doi, setLoadingMsg);
      if (result) {
        if (isDuplicate(result.paper_title, result.doi)) {
          setDoiError(`"${result.paper_title}" is already added.`);
        } else {
          const paper = {
            id: uid(),
            filename: result.doi,
            title: result.paper_title,
            doi: result.doi,
            authors: result.authors || "",
            year: result.year || null,
            journal: result.journal || null,
            refs: result.references || [],
          };
          setPapers(prev => [...prev, paper]);
          setDoiInput("");
        }
      } else {
        setDoiError(`Could not resolve: ${doi}`);
      }
    }
    setLoading(false);
    setLoadingMsg("");
  }, [isDuplicate]);

  const saveZoteroConfig = useCallback((config) => {
    setZoteroConfig(config);
    localStorage.setItem("refgraph_zotero", JSON.stringify(config));
    if (!config.userId || !config.apiKey) {
      setZoteroCollections([]);
      setZoteroItems([]);
    }
  }, []);

  const loadZoteroLibrary = useCallback(async (collectionKey) => {
    if (!zoteroConfig.userId || !zoteroConfig.apiKey) return;
    setZoteroLoading(true);
    setZoteroError("");
    setZoteroSelectedCol(collectionKey || null);
    try {
      if (!collectionKey && zoteroCollections.length === 0) {
        const cols = await fetchZoteroCollections(zoteroConfig.userId, zoteroConfig.apiKey);
        if (cols) setZoteroCollections(cols);
      }
      const items = await fetchZoteroItems(zoteroConfig.userId, zoteroConfig.apiKey, collectionKey);
      if (items) setZoteroItems(items);
      else setZoteroError("Failed to load items");
    } catch {
      setZoteroError("Failed to connect to Zotero");
    }
    setZoteroLoading(false);
  }, [zoteroConfig, zoteroCollections.length]);

  const importZoteroItem = useCallback(async (item) => {
    const d = item.data || item;

    if (isDuplicate(d.title, d.DOI)) {
      setDoiError(`"${d.title || 'This item'}" is already added.`);
      return;
    }

    setLoading(true);
    setLoadingMsg(`Importing "${d.title?.slice(0, 40)}…"`);

    // If the item has a DOI, fetch full references via CrossRef
    if (d.DOI) {
      const result = await fetchRefsFromDOI(d.DOI, setLoadingMsg);
      if (result) {
        setPapers(prev => [...prev, {
          id: uid(), filename: d.DOI, title: result.paper_title, doi: result.doi,
          authors: result.authors || "", year: result.year || null, journal: result.journal || null,
          refs: result.references || [], source: "zotero",
        }]);
        setLoading(false);
        setLoadingMsg("");
        return;
      }
    }

    // Fallback: use Zotero metadata only
    const zAuthors = (d.creators || []).map(c => [c.firstName, c.lastName].filter(Boolean).join(" ")).join(", ");
    setPapers(prev => [...prev, {
      id: uid(), filename: d.key || d.title, title: d.title || "Untitled",
      doi: d.DOI || null, authors: zAuthors, year: d.date ? parseInt(d.date) || d.date : null,
      journal: d.publicationTitle || null, refs: [], source: "zotero",
    }]);
    setLoading(false);
    setLoadingMsg("");
  }, [isDuplicate]);

  const removePaper = (id) => {
    setPapers(prev => prev.filter(p => p.id !== id));
    setSelectedNode(null);
    if (selectedPaper === id) setSelectedPaper(null);
  };

  const exploreReference = useCallback(async (node) => {
    if (!node || node.type !== "ref") return;
    // Try to extract a DOI from the full reference text
    const doiMatch = node.fullRef?.match(/(?:DOI:\s*|doi\.org\/)(10\.\S+)/i);
    const doi = doiMatch?.[1]?.replace(/[.,;)\]]+$/, "");
    if (doi && isDuplicate(null, doi)) {
      setDoiError(`This reference is already added as a paper.`);
      return;
    }
    if (doi) {
      setLoading(true);
      setLoadingMsg(`Exploring "${node.label?.slice(0, 30)}…"`);
      const result = await fetchRefsFromDOI(doi, setLoadingMsg);
      if (result) {
        if (isDuplicate(result.paper_title, result.doi)) {
          setDoiError(`"${result.paper_title}" is already added.`);
        } else {
          setPapers(prev => [...prev, {
            id: uid(), filename: result.doi, title: result.paper_title, doi: result.doi,
            authors: result.authors || "", year: result.year || null, journal: result.journal || null,
            refs: result.references || [],
          }]);
          setSelectedNode(null);
        }
        setLoading(false);
        setLoadingMsg("");
        return;
      }
      setLoading(false);
      setLoadingMsg("");
    }
    // Fallback: try searching by title (use first meaningful chunk)
    const title = node.label || "";
    if (isDuplicate(title, null)) {
      setDoiError(`This reference is already added as a paper.`);
      return;
    }
    if (title && !/^10\.\d{4,}\//.test(title)) {
      setLoading(true);
      setLoadingMsg(`Searching for "${title.slice(0, 30)}…"`);
      try {
        const res = await fetch(`https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(title)}&rows=1`, {
          headers: CROSSREF_HEADERS
        });
        if (res.ok) {
          const data = await res.json();
          const item = data.message?.items?.[0];
          if (item?.DOI) {
            if (isDuplicate(null, item.DOI)) {
              setDoiError(`This reference is already added as a paper.`);
            } else {
              const result = await fetchRefsFromDOI(item.DOI, setLoadingMsg);
              if (result) {
                if (!isDuplicate(result.paper_title, result.doi)) {
                  setPapers(prev => [...prev, {
                    id: uid(), filename: result.doi, title: result.paper_title, doi: result.doi,
                    authors: result.authors || "", year: result.year || null, journal: result.journal || null,
                    refs: result.references || [],
                  }]);
                  setSelectedNode(null);
                }
              }
            }
          }
        }
      } catch (e) { console.warn("Title search failed:", e); }
      setLoading(false);
      setLoadingMsg("");
    }
  }, [isDuplicate]);

  const totalRefs = papers.reduce((s, p) => s + (p.refs?.length || 0), 0);
  const overlapCount = useMemo(() => {
    if (papers.length < 2) return 0;
    const refMap = new Map();
    papers.forEach(p => (p.refs || []).forEach(r => {
      const n = normalizeRef(extractTitle(r));
      if (!refMap.has(n)) refMap.set(n, new Set());
      refMap.get(n).add(p.id);
    }));
    return [...refMap.values()].filter(s => s.size > 1).length;
  }, [papers]);

  const filteredPapers = useMemo(() => {
    const yMin = options.yearMin ? parseInt(options.yearMin) : null;
    const yMax = options.yearMax ? parseInt(options.yearMax) : null;
    if (!yMin && !yMax) return papers;
    return papers.map(p => ({
      ...p,
      refs: (p.refs || []).filter(r => {
        const y = extractYear(r);
        if (!y) return true; // keep undated refs
        if (yMin && y < yMin) return false;
        if (yMax && y > yMax) return false;
        return true;
      }),
    }));
  }, [papers, options.yearMin, options.yearMax]);

  return (
    <div style={{ background: BG, minHeight: "100vh", color: TEXT, fontFamily: "'Syne', 'Segoe UI', sans-serif", display: "flex", flexDirection: "column" }}>
      {/* Header */}
      <header style={{ padding: "20px 28px", borderBottom: `1px solid ${BORDER}`, display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
          <div style={{ width: 36, height: 36, borderRadius: 8, background: `linear-gradient(135deg, ${ACCENT}, #B07CE8)`, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 18, fontWeight: 800, color: "#fff" }}>R</div>
          <div>
            <h1 style={{ margin: 0, fontSize: 18, fontWeight: 800, letterSpacing: "-0.02em" }}>RefGraph</h1>
            <p style={{ margin: 0, fontSize: 11, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace" }}>recursive reference explorer</p>
          </div>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        {/* Stats */}
        {papers.length > 0 && (
          <div style={{ display: "flex", gap: 20 }}>
            {[
              { label: "Papers", value: papers.length, color: ACCENT },
              { label: "References", value: totalRefs, color: "#50C878" },
              { label: "Overlaps", value: overlapCount, color: "#FFD93D" },
            ].map(s => (
              <div key={s.label} style={{ textAlign: "center" }}>
                <div style={{ fontSize: 20, fontWeight: 800, color: s.color, fontFamily: "'JetBrains Mono', monospace" }}>{s.value}</div>
                <div style={{ fontSize: 9, color: TEXT_DIM, textTransform: "uppercase", letterSpacing: 1.5, fontFamily: "'JetBrains Mono', monospace" }}>{s.label}</div>
              </div>
            ))}
          </div>
        )}
        <button onClick={() => setShowSettings(true)}
          style={{
            background: "none", border: `1px solid ${BORDER}`, borderRadius: 8, padding: "8px 10px",
            color: TEXT_DIM, cursor: "pointer", fontSize: 16, lineHeight: 1, transition: "all 0.15s",
          }}
          onMouseEnter={e => { e.target.style.borderColor = ACCENT; e.target.style.color = ACCENT; }}
          onMouseLeave={e => { e.target.style.borderColor = BORDER; e.target.style.color = TEXT_DIM; }}
          title="Settings"
        >⚙</button>
        </div>
      </header>

      <div style={{ display: "flex", flex: 1, overflow: "hidden" }}>
        {/* Sidebar */}
        <aside style={{ width: sidebarCollapsed ? 0 : sidebarWidth, minWidth: sidebarCollapsed ? 0 : 200, maxWidth: sidebarCollapsed ? 0 : 600, borderRight: sidebarCollapsed ? "none" : `1px solid ${BORDER}`, display: "flex", flexDirection: "column", flexShrink: 0, transition: sidebarDragRef.current ? "none" : "width 0.2s", overflow: "hidden" }}>

          {/* Input mode toggle + upload area */}
          <div style={{ borderBottom: `1px solid ${BORDER}` }}>
            {/* Toggle tabs */}
            <div style={{ display: "flex", borderBottom: `1px solid ${BORDER}` }}>
              {[{ key: "doi", label: "🔗 DOI" }, { key: "zotero", label: "📚 Zotero" }].map(t => (
                <button key={t.key} onClick={() => { setInputMode(t.key); setDoiError(""); }}
                  style={{
                    flex: 1, padding: "10px 0", background: inputMode === t.key ? `${ACCENT}10` : "transparent",
                    border: "none", borderBottom: inputMode === t.key ? `2px solid ${ACCENT}` : "2px solid transparent",
                    color: inputMode === t.key ? ACCENT : TEXT_DIM, fontSize: 11, fontFamily: "'JetBrains Mono', monospace",
                    fontWeight: inputMode === t.key ? 600 : 400, cursor: "pointer", transition: "all 0.15s"
                  }}
                >{t.label}</button>
              ))}
            </div>

            {inputMode === "doi" && (
              <div style={{ padding: 20 }}>
                <textarea
                  value={doiInput}
                  onChange={(e) => setDoiInput(e.target.value)}
                  placeholder={"Paste DOI(s) here…\ne.g. 10.1038/s41586-024-07487-w\n\nSeparate multiple with commas or new lines"}
                  style={{
                    width: "100%", minHeight: 90, padding: 12, borderRadius: 10, border: `1px solid ${doiError ? "#E8675A" : BORDER}`,
                    background: BG, color: TEXT, fontSize: 12, fontFamily: "'JetBrains Mono', monospace",
                    resize: "vertical", outline: "none", boxSizing: "border-box", lineHeight: 1.6,
                  }}
                  onFocus={(e) => e.target.style.borderColor = ACCENT}
                  onBlur={(e) => e.target.style.borderColor = doiError ? "#E8675A" : BORDER}
                />
                {doiError && <div style={{ color: "#E8675A", fontSize: 11, marginTop: 6, fontFamily: "'JetBrains Mono', monospace" }}>{doiError}</div>}
                <button
                  onClick={() => handleDOI(doiInput)}
                  disabled={!doiInput.trim() || loading}
                  style={{
                    width: "100%", marginTop: 10, padding: "10px 0", borderRadius: 8, border: "none",
                    background: doiInput.trim() && !loading ? `linear-gradient(135deg, ${ACCENT}, #B07CE8)` : BORDER,
                    color: doiInput.trim() && !loading ? "#fff" : TEXT_DIM, fontSize: 12, fontWeight: 600,
                    fontFamily: "'JetBrains Mono', monospace", cursor: doiInput.trim() && !loading ? "pointer" : "not-allowed",
                    transition: "all 0.2s",
                  }}
                >
                  {loading ? "Looking up…" : "Fetch References"}
                </button>
              </div>
            )}
            {inputMode === "zotero" && (
              <div style={{ padding: 20 }}>
                {!zoteroConfig.userId || !zoteroConfig.apiKey ? (
                  <div style={{ textAlign: "center" }}>
                    <div style={{ fontSize: 28, marginBottom: 8, opacity: 0.4 }}>📚</div>
                    <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4 }}>
                      Import from Zotero
                    </div>
                    <div style={{ fontSize: 11, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", marginBottom: 14, lineHeight: 1.6 }}>
                      Quick one-time setup (~30 sec)
                    </div>
                    <button onClick={() => setShowSettings(true)}
                      style={{
                        padding: "9px 20px", borderRadius: 8, border: "none",
                        background: `linear-gradient(135deg, ${ACCENT}, #B07CE8)`,
                        color: "#fff", fontSize: 12, fontWeight: 600,
                        fontFamily: "'JetBrains Mono', monospace", cursor: "pointer",
                      }}
                    >Connect Zotero →</button>
                  </div>
                ) : (
                  <div>
                    {/* Collection selector */}
                    <select
                      value={zoteroSelectedCol || ""}
                      onChange={(e) => loadZoteroLibrary(e.target.value || null)}
                      style={{
                        width: "100%", padding: 9, borderRadius: 8, border: `1px solid ${BORDER}`,
                        background: BG, color: TEXT, fontSize: 12, fontFamily: "'JetBrains Mono', monospace",
                        outline: "none", boxSizing: "border-box", marginBottom: 10, cursor: "pointer",
                      }}
                    >
                      <option value="">All Items</option>
                      {zoteroCollections.map(c => (
                        <option key={c.key} value={c.key}>{c.data?.name || c.key}</option>
                      ))}
                    </select>
                    <button onClick={() => loadZoteroLibrary(zoteroSelectedCol)} disabled={zoteroLoading}
                      style={{
                        width: "100%", padding: "9px 0", borderRadius: 8, border: "none",
                        background: !zoteroLoading ? `linear-gradient(135deg, ${ACCENT}, #B07CE8)` : BORDER,
                        color: !zoteroLoading ? "#fff" : TEXT_DIM, fontSize: 12, fontWeight: 600,
                        fontFamily: "'JetBrains Mono', monospace", cursor: !zoteroLoading ? "pointer" : "not-allowed",
                        transition: "all 0.2s", marginBottom: 10,
                      }}
                    >{zoteroLoading ? "Loading…" : "Load Library"}</button>
                    {zoteroError && <div style={{ color: "#E8675A", fontSize: 11, marginBottom: 8, fontFamily: "'JetBrains Mono', monospace" }}>{zoteroError}</div>}
                    {zoteroItems.length > 0 && (
                      <input
                        value={zoteroSearch} onChange={e => setZoteroSearch(e.target.value)}
                        placeholder="Search library…"
                        style={{
                          width: "100%", padding: 8, borderRadius: 8, border: `1px solid ${BORDER}`,
                          background: BG, color: TEXT, fontSize: 11, fontFamily: "'JetBrains Mono', monospace",
                          outline: "none", boxSizing: "border-box", marginBottom: 8,
                        }}
                        onFocus={e => e.target.style.borderColor = ACCENT}
                        onBlur={e => e.target.style.borderColor = BORDER}
                      />
                    )}
                    <div style={{ maxHeight: 240, overflowY: "auto" }}>
                      {zoteroItems.filter(item => {
                        if (!zoteroSearch.trim()) return true;
                        const d = item.data || item;
                        const q = zoteroSearch.toLowerCase();
                        return (d.title || "").toLowerCase().includes(q) ||
                          (d.creators || []).some(c => ((c.lastName || "") + " " + (c.firstName || "")).toLowerCase().includes(q)) ||
                          (d.date || "").includes(q);
                      }).map(item => {
                        const d = item.data || item;
                        return (
                          <div key={item.key} style={{
                            padding: 10, marginBottom: 4, background: BG, borderRadius: 6,
                            border: `1px solid ${BORDER}`, cursor: "pointer", transition: "all 0.15s",
                          }}
                            onClick={() => importZoteroItem(item)}
                            onMouseEnter={e => e.currentTarget.style.borderColor = ACCENT}
                            onMouseLeave={e => e.currentTarget.style.borderColor = BORDER}
                          >
                            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 3, lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" }}>
                              {d.title || "Untitled"}
                            </div>
                            <div style={{ fontSize: 10, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace" }}>
                              {d.creators?.[0]?.lastName}{d.creators?.length > 1 ? " et al." : ""} {d.date ? `(${d.date})` : ""}
                              {d.DOI && <span style={{ marginLeft: 6, color: ACCENT }}>DOI</span>}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Loading */}
          {loading && (
            <div style={{ padding: 16, borderBottom: `1px solid ${BORDER}` }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <div style={{
                  width: 18, height: 18, border: `2px solid ${ACCENT}`, borderTopColor: "transparent", borderRadius: "50%",
                  animation: "refspin 0.8s linear infinite"
                }} />
                <span style={{ fontSize: 12, color: ACCENT, fontFamily: "'JetBrains Mono', monospace" }}>{loadingMsg}</span>
              </div>
            </div>
          )}

          {/* Paper search */}
          {papers.length > 0 && (
            <div style={{ padding: "8px 12px", borderBottom: `1px solid ${BORDER}` }}>
              <input
                value={paperSearch} onChange={e => setPaperSearch(e.target.value)}
                placeholder="Search papers…"
                style={{
                  width: "100%", padding: "7px 10px", borderRadius: 8, border: `1px solid ${BORDER}`,
                  background: BG, color: TEXT, fontSize: 11, fontFamily: "'JetBrains Mono', monospace",
                  outline: "none", boxSizing: "border-box",
                }}
                onFocus={e => e.target.style.borderColor = ACCENT}
                onBlur={e => e.target.style.borderColor = BORDER}
              />
            </div>
          )}

          {/* Paper list */}
          <div style={{ flex: 1, overflowY: "auto", padding: 12 }}>
            {papers.length === 0 && !loading && (
              <div style={{ padding: 24, textAlign: "center", color: TEXT_DIM, fontSize: 12, fontFamily: "'JetBrains Mono', monospace", lineHeight: 1.7 }}>
                Enter DOIs or import from Zotero<br />to extract and visualize<br />their reference networks
              </div>
            )}
            {papers.filter(p => {
              if (!paperSearch.trim()) return true;
              const q = paperSearch.toLowerCase();
              return (p.title || "").toLowerCase().includes(q) ||
                (p.authors || "").toLowerCase().includes(q) ||
                (p.doi || "").toLowerCase().includes(q) ||
                (p.refs || []).some(r => r.toLowerCase().includes(q));
            }).map((p) => {
              const i = papers.indexOf(p);
              const isOpen = selectedPaper === p.id;
              return (
                <div key={p.id} style={{
                  background: isOpen ? `${COLORS[i % COLORS.length]}08` : SURFACE,
                  border: `1px solid ${isOpen ? COLORS[i % COLORS.length] + "44" : BORDER}`,
                  borderRadius: 10, marginBottom: 8, transition: "all 0.15s", overflow: "hidden",
                }}>
                  {/* Clickable header */}
                  <div
                    onClick={() => setSelectedPaper(isOpen ? null : p.id)}
                    style={{ display: "flex", alignItems: "start", gap: 10, padding: 14, cursor: "pointer" }}
                  >
                    <div style={{ width: 10, height: 10, borderRadius: "50%", background: COLORS[i % COLORS.length], marginTop: 4, flexShrink: 0 }} />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 4, lineHeight: 1.3, overflow: "hidden", textOverflow: "ellipsis", display: "-webkit-box", WebkitLineClamp: isOpen ? "none" : 2, WebkitBoxOrient: "vertical" }}>{p.title}</div>
                      <div style={{ fontSize: 11, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", display: "flex", alignItems: "center", gap: 8 }}>
                        {p.refs?.length || 0} references
                        {p.source === "zotero" && <span style={{ fontSize: 9, padding: "1px 6px", borderRadius: 10, background: "#B07CE818", color: "#B07CE8" }}>Zotero</span>}
                        {p.source !== "zotero" && <span style={{ fontSize: 9, padding: "1px 6px", borderRadius: 10, background: `${ACCENT}18`, color: ACCENT }}>DOI</span>}
                      </div>
                    </div>
                    <span style={{ color: TEXT_DIM, fontSize: 12, flexShrink: 0, transform: isOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s" }}>▾</span>
                  </div>

                  {/* Expanded detail panel */}
                  {isOpen && (
                    <div style={{ padding: "0 14px 14px", borderTop: `1px solid ${BORDER}`, marginTop: 0 }}>
                      <div style={{ paddingTop: 12, display: "flex", flexDirection: "column", gap: 10 }}>
                        {p.authors && (
                          <div>
                            <div style={{ fontSize: 9, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", textTransform: "uppercase", letterSpacing: 1, marginBottom: 3 }}>Authors</div>
                            <div style={{ fontSize: 12, color: TEXT, lineHeight: 1.5 }}>{p.authors}</div>
                          </div>
                        )}
                        {p.year && (
                          <div>
                            <div style={{ fontSize: 9, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", textTransform: "uppercase", letterSpacing: 1, marginBottom: 3 }}>Published</div>
                            <div style={{ fontSize: 12, color: TEXT }}>{p.year}</div>
                          </div>
                        )}
                        {p.journal && (
                          <div>
                            <div style={{ fontSize: 9, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", textTransform: "uppercase", letterSpacing: 1, marginBottom: 3 }}>Journal</div>
                            <div style={{ fontSize: 12, color: TEXT, fontStyle: "italic" }}>{p.journal}</div>
                          </div>
                        )}
                        {p.doi && (
                          <div>
                            <div style={{ fontSize: 9, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", textTransform: "uppercase", letterSpacing: 1, marginBottom: 3 }}>DOI</div>
                            <a
                              href={`https://doi.org/${p.doi}`} target="_blank" rel="noopener noreferrer"
                              style={{ fontSize: 12, color: ACCENT, fontFamily: "'JetBrains Mono', monospace", textDecoration: "none", wordBreak: "break-all" }}
                              onMouseEnter={e => e.target.style.textDecoration = "underline"}
                              onMouseLeave={e => e.target.style.textDecoration = "none"}
                            >{p.doi}</a>
                          </div>
                        )}
                        <button onClick={(e) => { e.stopPropagation(); removePaper(p.id); }}
                          style={{
                            marginTop: 4, padding: "6px 0", borderRadius: 6, border: `1px solid #E8675A33`,
                            background: "transparent", color: "#E8675A", fontSize: 11,
                            fontFamily: "'JetBrains Mono', monospace", cursor: "pointer",
                          }}
                        >Remove paper</button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        {/* Sidebar resize handle + collapse toggle */}
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0, position: "relative", zIndex: 10 }}>
          {/* Collapse/expand button */}
          <button
            onClick={() => setSidebarCollapsed(c => !c)}
            style={{
              position: "absolute", top: 8, left: "50%", transform: "translateX(-50%)",
              width: 22, height: 22, borderRadius: "50%", border: `1px solid ${BORDER}`,
              background: SURFACE, color: TEXT_DIM, fontSize: 10, cursor: "pointer",
              display: "flex", alignItems: "center", justifyContent: "center", zIndex: 20,
              transition: "all 0.15s",
            }}
            onMouseEnter={e => { e.currentTarget.style.borderColor = ACCENT; e.currentTarget.style.color = ACCENT; }}
            onMouseLeave={e => { e.currentTarget.style.borderColor = BORDER; e.currentTarget.style.color = TEXT_DIM; }}
            title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            {sidebarCollapsed ? "▸" : "◂"}
          </button>
          {/* Drag handle */}
          {!sidebarCollapsed && (
            <div
              style={{
                width: 5, cursor: "col-resize", height: "100%",
                background: "transparent", transition: "background 0.15s",
              }}
              onMouseEnter={e => e.currentTarget.style.background = `${ACCENT}44`}
              onMouseLeave={e => { if (!sidebarDragRef.current) e.currentTarget.style.background = "transparent"; }}
              onMouseDown={(e) => {
                e.preventDefault();
                sidebarDragRef.current = true;
                const startX = e.clientX;
                const startW = sidebarWidth;
                const onMove = (ev) => {
                  const newW = Math.min(600, Math.max(200, startW + ev.clientX - startX));
                  setSidebarWidth(newW);
                };
                const onUp = () => {
                  sidebarDragRef.current = null;
                  document.removeEventListener("mousemove", onMove);
                  document.removeEventListener("mouseup", onUp);
                };
                document.addEventListener("mousemove", onMove);
                document.addEventListener("mouseup", onUp);
              }}
            />
          )}
        </div>

        {/* Main content */}
        <main style={{ flex: 1, display: "flex", flexDirection: "column", position: "relative", overflow: "hidden" }}>
          {/* View tabs */}
          <div style={{ display: "flex", gap: 2, padding: "12px 20px", borderBottom: `1px solid ${BORDER}` }}>
            {[
              { key: "graph", label: "⬡ Graph", desc: "Network view" },
              { key: "timeline", label: "⏤ Timeline", desc: "Temporal view" },
              { key: "tree", label: "⌗ Tree", desc: "Citation tree" },
              { key: "overlap", label: "◎ Overlap", desc: "Shared refs" },
              { key: "list", label: "≡ List", desc: "All references" },
            ].map(t => (
              <button key={t.key} onClick={() => { setView(t.key); setSelectedNode(null); }}
                style={{
                  background: view === t.key ? `${ACCENT}18` : "transparent",
                  border: `1px solid ${view === t.key ? ACCENT : "transparent"}`,
                  borderRadius: 8, padding: "8px 16px", cursor: "pointer", color: view === t.key ? ACCENT : TEXT_DIM,
                  fontSize: 12, fontFamily: "'JetBrains Mono', monospace", fontWeight: view === t.key ? 600 : 400,
                  transition: "all 0.15s"
                }}
              >
                {t.label}
              </button>
            ))}
          </div>

          {/* View content */}
          <div style={{ flex: 1, overflow: "auto", position: "relative" }}>
            {papers.length === 0 ? (
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", gap: 16, padding: 40 }}>
                <div style={{ fontSize: 64, opacity: 0.15 }}>⬡</div>
                <div style={{ color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", fontSize: 14, textAlign: "center", lineHeight: 1.8 }}>
                  Enter DOIs or upload papers to<br />generate the reference graph
                </div>
              </div>
            ) : view === "graph" ? (
              <>
                {/* Graph search to highlight nodes */}
                <div style={{ position: "absolute", top: 12, left: 16, zIndex: 20, display: "flex", alignItems: "center", gap: 8 }}>
                  <input
                    value={graphSearch} onChange={e => setGraphSearch(e.target.value)}
                    placeholder="Highlight nodes…"
                    style={{
                      width: 200, padding: "6px 10px", borderRadius: 8, border: `1px solid ${BORDER}`,
                      background: `${SURFACE}ee`, color: TEXT, fontSize: 11, fontFamily: "'JetBrains Mono', monospace",
                      outline: "none", boxSizing: "border-box", backdropFilter: "blur(8px)",
                    }}
                    onFocus={e => e.target.style.borderColor = ACCENT}
                    onBlur={e => e.target.style.borderColor = BORDER}
                  />
                  {graphSearch && (
                    <button onClick={() => setGraphSearch("")}
                      style={{ background: "none", border: "none", color: TEXT_DIM, cursor: "pointer", fontSize: 14 }}>×</button>
                  )}
                </div>
                <ForceGraph papers={filteredPapers} onNodeClick={setSelectedNode} onNodeDblClick={exploreReference} options={options} highlightFilter={graphSearch} />
                <NodeDetail node={selectedNode} onClose={() => setSelectedNode(null)} onExplore={exploreReference} papers={filteredPapers} />
                <div style={{ position: "absolute", bottom: 16, left: 16, display: "flex", gap: 16, fontSize: 10, fontFamily: "'JetBrains Mono', monospace", color: TEXT_DIM }}>
                  <span><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: ACCENT, border: "2px solid #fff", marginRight: 4, verticalAlign: "middle" }} />Paper</span>
                  <span><span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: softenColor(ACCENT), marginRight: 4, verticalAlign: "middle" }} />Reference</span>
                  <span><span style={{ display: "inline-block", width: 10, height: 10, borderRadius: "50%", background: `linear-gradient(135deg, ${COLORS[0]}, ${COLORS[1]})`, marginRight: 4, verticalAlign: "middle" }} />Shared</span>
                  <span><span style={{ display: "inline-block", width: 14, height: 2, background: ACCENT, marginRight: 4, verticalAlign: "middle" }} />→ Cites</span>
                </div>
              </>
            ) : view === "timeline" ? (
              <>
                <Timeline papers={filteredPapers} onRefClick={setSelectedNode} onRefDblClick={exploreReference} hideReferences={options.hideReferences} />
                <NodeDetail node={selectedNode} onClose={() => setSelectedNode(null)} onExplore={exploreReference} papers={filteredPapers} />
              </>
            ) : view === "tree" ? (
              <>
                <FamilyTree papers={filteredPapers} onNodeClick={setSelectedNode} onNodeDblClick={exploreReference} />
                <NodeDetail node={selectedNode} onClose={() => setSelectedNode(null)} onExplore={exploreReference} papers={filteredPapers} />
              </>
            ) : view === "overlap" ? (
              <OverlapPanel papers={filteredPapers} />
            ) : (
              /* List view */
              <div style={{ padding: 20, display: "flex", flexDirection: "column", height: "100%", overflow: "hidden" }}>
                <div style={{ flexShrink: 0, marginBottom: 16 }}>
                  <input
                    value={listSearch} onChange={e => setListSearch(e.target.value)}
                    placeholder="Search all references…"
                    style={{
                      width: "100%", padding: "10px 14px", borderRadius: 10, border: `1px solid ${BORDER}`,
                      background: SURFACE, color: TEXT, fontSize: 13, fontFamily: "'JetBrains Mono', monospace",
                      outline: "none", boxSizing: "border-box",
                    }}
                    onFocus={e => e.target.style.borderColor = ACCENT}
                    onBlur={e => e.target.style.borderColor = BORDER}
                  />
                  {listSearch.trim() && (
                    <div style={{ fontSize: 11, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace", marginTop: 6 }}>
                      {filteredPapers.reduce((s, p) => s + (p.refs || []).filter(r => r.toLowerCase().includes(listSearch.toLowerCase())).length, 0)} results across {filteredPapers.filter(p => (p.refs || []).some(r => r.toLowerCase().includes(listSearch.toLowerCase()))).length} papers
                    </div>
                  )}
                </div>
                <div style={{ flex: 1, overflowY: "auto" }}>
                  {filteredPapers.map((p, pi) => {
                    const q = listSearch.toLowerCase().trim();
                    const refs = q
                      ? (p.refs || []).filter(r => r.toLowerCase().includes(q))
                      : (p.refs || []);
                    if (q && refs.length === 0) return null;
                    return (
                      <div key={p.id} style={{ marginBottom: 28 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
                          <div style={{ width: 10, height: 10, borderRadius: "50%", background: COLORS[pi % COLORS.length] }} />
                          <h3 style={{ margin: 0, fontSize: 15, fontWeight: 700 }}>{p.title}</h3>
                          <span style={{ fontSize: 11, color: TEXT_DIM, fontFamily: "'JetBrains Mono', monospace" }}>({refs.length}{q ? ` / ${p.refs?.length || 0}` : ""})</span>
                        </div>
                        {refs.map((r, ri) => (
                          <div key={ri} style={{ padding: "10px 14px", marginBottom: 4, background: SURFACE, borderRadius: 6, fontSize: 12, color: TEXT_DIM, lineHeight: 1.6, fontFamily: "'JetBrains Mono', monospace", borderLeft: `3px solid ${COLORS[pi % COLORS.length]}20` }}>
                            <span style={{ color: `${COLORS[pi % COLORS.length]}88`, marginRight: 8 }}>[{ri + 1}]</span>{r}
                          </div>
                        ))}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </main>
      </div>
      {showSettings && <SettingsModal onClose={() => setShowSettings(false)} zoteroConfig={zoteroConfig} onSaveZotero={saveZoteroConfig} options={options} onSaveOptions={saveOptions} />}
    </div>
  );
}
