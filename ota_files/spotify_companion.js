/* SoundBridge Run — Spotify Companion Mode (Bulletproof Native PKCE + PolicyRanker Queue DJ).
 *
 * Why NO fake proxy audio bumpers / pause-play hacks:
 *   Spotify REST latency + mismatched corpus snippets break stride twice and sound like ads.
 *   Instead, Spotify handles buttery-smooth native Crossfade (5-8s), while our REAL trained
 *   PolicyRanker neural net + 20s-average running curve pick the exact next song whose BPM,
 *   energy, and Camelot key blend cleanest with what's playing!
 */
(function () {
  "use strict";

  const DEFAULT_CLIENT_ID = "06374e0c8a1e4b82b37414459c460a72";
  const TOK_KEY = "soundbridge_spotify_tokens_v1";
  const PKCE_KEY = "soundbridge_spotify_pkce_v1";
  const CID_KEY = "soundbridge_spotify_cid_v1";
  const LAST_PL_KEY = "soundbridge_spotify_last_pl_v1";
  const SCOPES = [
    "user-read-private",
    "user-read-playback-state",
    "user-modify-playback-state",
    "playlist-read-private",
    "playlist-read-collaborative"
  ].join(" ");

  const KEY_TO_CAM_MAJ = ["8B", "3B", "10B", "5B", "12B", "7B", "2B", "9B", "4B", "11B", "6B", "1B"];
  const KEY_TO_CAM_MIN = ["5A", "12A", "7A", "2A", "9A", "4A", "11A", "6A", "1A", "8A", "3A", "10A"];

  const el = {
    status: document.getElementById("spStatus"),
    connectBtn: document.getElementById("spConnectBtn"),
    disconnectBtn: document.getElementById("spDisconnectBtn"),
    playlistSelect: document.getElementById("spPlaylistSelect"),
    loadTracksBtn: document.getElementById("spLoadTracksBtn"),
    deviceSelect: document.getElementById("spDeviceSelect"),
    refreshDevBtn: document.getElementById("spRefreshDevBtn"),
    openAppBtn: document.getElementById("spOpenAppBtn"),
    prevBtn: document.getElementById("spPrevBtn"),
    playPauseBtn: document.getElementById("spPlayPauseBtn"),
    nextBtn: document.getElementById("spNextBtn"),
    gpuUrlInput: document.getElementById("spGpuUrlInput"),
    gpuSaveBtn: document.getElementById("spGpuSaveBtn"),
    gpuPingBtn: document.getElementById("spGpuPingBtn"),
    gpuStatus: document.getElementById("spGpuStatus"),
    allowDemoFallbackChk: document.getElementById("spAllowDemoFallbackChk"),
    autoToggle: document.getElementById("spAutoQueueChk"),
    autoBridgeChk: document.getElementById("spAutoBridgeChk"),
    bridgeModeSelect: document.getElementById("spBridgeModeSelect"),
    testBridgeBtn: document.getElementById("spTestBridgeBtn"),
    bridgeFadeInput: document.getElementById("spBridgeFadeInput"),
    bridgeFadeVal: document.getElementById("spBridgeFadeVal"),
    bridgeVolInput: document.getElementById("spBridgeVolInput"),
    bridgeVolVal: document.getElementById("spBridgeVolVal"),
    aiStatus: document.getElementById("spAiStatus"),
    bridgeStatus: document.getElementById("spBridgeStatus"),
    voteRow: document.getElementById("spVoteRow"),
    voteLabel: document.getElementById("spVoteLabel"),
    voteGoodBtn: document.getElementById("spVoteGoodBtn"),
    voteBadBtn: document.getElementById("spVoteBadBtn"),
    queueNowBtn: document.getElementById("spQueueNowBtn"),
    nowText: document.getElementById("spNowText"),
    queueLog: document.getElementById("spQueueLog"),
    cidInput: document.getElementById("spClientIdInput"),
    plWrap: document.getElementById("spFullPlaylistWrap"),
    plCount: document.getElementById("spPlaylistCount"),
    plList: document.getElementById("spPlaylistList"),
    plSortBtn: document.getElementById("spSortOrderBtn"),
    cmDetails: document.getElementById("spCorpusDetails"),
    cmSongA: document.getElementById("cmSongASelect"),
    cmSongB: document.getElementById("cmSongBSelect"),
    cmSearch8kBtn: document.getElementById("cmSearch8kBtn"),
    cmRunBtn: document.getElementById("cmRunBtn"),
    cmPlayBtn: document.getElementById("cmPlayBtn"),
    cmStatus: document.getElementById("cmStatus"),
    cmCanvas: document.getElementById("cmCanvas"),
    cmMetrics: document.getElementById("cmMetrics"),
    cmMatchesList: document.getElementById("cmMatchesList"),
    cmAudio: document.getElementById("cmAudio")
  };

  if (!el.connectBtn) return;

  const nativeAuth = (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.SpotifyAuth) || null;
  const isNative = !!nativeAuth;
  const REDIRECT_URI = isNative ? "soundbridgerun://callback" : "http://127.0.0.1:8000/callback";

  let tokens = loadJson(TOK_KEY);
  let tracks = [];
  let playedUris = new Set();
  let lastQueuedForTrackId = null;
  let pollTimer = null;
  let enrichedCount = 0;
  let lastHandledCode = null;
  let sortMode = "playlist"; // "playlist" | "ai"
  let currentPlayingId = null;
  let corpusCache = null; // { tracks, bridges }
  let activeMatches = [];
  let activeMatchIdx = 0;
  let bridgeCtx = null;
  let preparedBridge = null; // { forTrackId, nextTrack, buffer, label, score, source }
  let lastBridgeMeta = null;
  let lastBridgedForTrackId = null;
  let preparingForTrackId = null;
  let pollInFlight = false;
  let handoffBusy = false;
  let spVolumeAllowed = true;
  let spIsPlaying = false;
  let selectedPlaylistId = null;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const PREFS_KEY = "soundbridge_sp_bridge_prefs_v1";

  function loadJson(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (_) { return null; } }
  function saveJson(k, v) { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} }
  function cleanClientId(raw) {
    return String(raw || "").replace(/["'\s]+/g, "").trim();
  }
  function getClientId() {
    const raw = (el.cidInput && el.cidInput.value) || localStorage.getItem(CID_KEY) || DEFAULT_CLIENT_ID;
    return cleanClientId(raw);
  }
  function setStatus(msg) { if (el.status) el.status.textContent = msg; }

  function b64url(bytes) {
    let s = "";
    const u8 = new Uint8Array(bytes);
    for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  async function startLogin() {
    const cid = getClientId();
    if (!cid) { setStatus("Enter Spotify Client ID first."); return; }
    if (el.cidInput) el.cidInput.value = cid;
    try { localStorage.setItem(CID_KEY, cid); } catch (_) {}

    if (isNative && nativeAuth.startLogin) {
      setStatus("Opening Spotify login in browser…");
      try {
        await nativeAuth.startLogin({ clientId: cid, redirectUri: REDIRECT_URI, scopes: SCOPES });
      } catch (e) {
        setStatus(`Login launch failed: ${e.message}`);
      }
      return;
    }

    // Web fallback requires secure context (127.0.0.1 / HTTPS) for crypto.subtle
    if (!window.crypto || !window.crypto.subtle) {
      setStatus("Web Spotify login needs HTTPS or http://127.0.0.1:8000 (not LAN HTTP). Use the Android APK!");
      return;
    }
    const rand = new Uint8Array(48);
    crypto.getRandomValues(rand);
    const verifier = b64url(rand);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const challenge = b64url(digest);
    saveJson(PKCE_KEY, { verifier, redirect: REDIRECT_URI, cid });

    const params = new URLSearchParams({
      response_type: "code", client_id: cid, scope: SCOPES,
      redirect_uri: REDIRECT_URI, code_challenge_method: "S256",
      code_challenge: challenge, show_dialog: "true"
    });
    window.location.href = `https://accounts.spotify.com/authorize?${params.toString()}`;
  }

  async function handleRedirectUrl(rawUrl) {
    if (!rawUrl) return;
    const qIdx = rawUrl.indexOf("?");
    if (qIdx < 0) return;
    const sp = new URLSearchParams(rawUrl.slice(qIdx + 1));
    const err = sp.get("error");
    if (err) { setStatus(`Spotify login denied: ${err}`); return; }
    const code = sp.get("code");
    if (!code) return;
    if (code === lastHandledCode) return;
    lastHandledCode = code;

    setStatus("Callback received — exchanging Spotify token…");
    try {
      let data;
      if (isNative && nativeAuth.exchangeCode) {
        data = await nativeAuth.exchangeCode({ code });
      } else {
        const pkce = loadJson(PKCE_KEY);
        if (!pkce || !pkce.verifier) throw new Error("Missing PKCE verifier — tap Connect Spotify again.");
        const body = new URLSearchParams({
          client_id: pkce.cid || getClientId(), grant_type: "authorization_code",
          code, redirect_uri: pkce.redirect || REDIRECT_URI, code_verifier: pkce.verifier
        });
        const r = await fetch("https://accounts.spotify.com/api/token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString()
        });
        data = await r.json();
        if (!r.ok) throw new Error(data.error_description || data.error || `HTTP ${r.status}`);
        saveJson(PKCE_KEY, null);
      }

      tokens = {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_at: Date.now() + ((data.expires_in || 3600) - 60) * 1000
      };
      saveJson(TOK_KEY, tokens);
      if (!isNative && window.history && window.history.replaceState) {
        window.history.replaceState({}, document.title, window.location.pathname);
      }
      syncAuthUI();
      await loadPlaylists();
    } catch (e) {
      setStatus(`Spotify auth failed: ${e.message}. Check Redirect URI (soundbridgerun://callback) & User Management in Spotify Dashboard.`);
    }
  }

  async function ensureToken() {
    if (!tokens) return null;
    if (Date.now() < (tokens.expires_at || 0)) return tokens.access_token;
    if (!tokens.refresh_token) return null;
    try {
      let data;
      if (isNative && nativeAuth.refreshToken) {
        data = await nativeAuth.refreshToken({ refreshToken: tokens.refresh_token, clientId: getClientId() });
      } else {
        const body = new URLSearchParams({ client_id: getClientId(), grant_type: "refresh_token", refresh_token: tokens.refresh_token });
        const r = await fetch("https://accounts.spotify.com/api/token", {
          method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString()
        });
        if (!r.ok) throw new Error("refresh failed");
        data = await r.json();
      }
      tokens.access_token = data.access_token;
      if (data.refresh_token) tokens.refresh_token = data.refresh_token;
      tokens.expires_at = Date.now() + ((data.expires_in || 3600) - 60) * 1000;
      saveJson(TOK_KEY, tokens);
      return tokens.access_token;
    } catch (_) {
      tokens = null; saveJson(TOK_KEY, null); syncAuthUI(); return null;
    }
  }

  async function spFetch(path, opts = {}) {
    const tok = await ensureToken();
    if (!tok) throw new Error("Not signed in to Spotify");
    const r = await fetch(`https://api.spotify.com/v1${path}`, {
      ...opts, headers: { Authorization: `Bearer ${tok}`, ...(opts.headers || {}) }
    });
    if (r.status === 204) return null;
    if (r.status === 401) { setStatus("Session expired — tap Connect Spotify again."); throw new Error("401"); }
    if (r.status === 403) {
      let detail = "";
      try {
        const txt = await r.text();
        try { const j = JSON.parse(txt); detail = (j && j.error && j.error.message) || txt; }
        catch (_) { detail = txt; }
      } catch (_) {}
      detail = String(detail || "").replace(/\s+/g, " ").trim().slice(0, 140);
      const cleanPath = path.split("?")[0];
      throw new Error(`403 on ${cleanPath}${detail ? ": " + detail : ""} (check User Management allowlist + Spotify Premium + re-login)`);
    }
    if (!r.ok) {
      let msg = `HTTP ${r.status}`;
      try { const j = await r.json(); if (j && j.error && j.error.message) msg = j.error.message; } catch (_) {}
      throw new Error(msg);
    }
    const text = await r.text();
    if (!text || !text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch (_) {
      // Spotify POST /me/player/queue returns HTTP 200 with empty or non-JSON body on success!
      return null;
    }
  }

  function syncAuthUI() {
    const authed = !!(tokens && tokens.access_token);
    el.connectBtn.style.display = authed ? "none" : "inline-block";
    el.disconnectBtn.style.display = authed ? "inline-block" : "none";
    el.playlistSelect.disabled = !authed;
    el.loadTracksBtn.disabled = !authed;
    if (el.deviceSelect) el.deviceSelect.disabled = !authed;
    if (el.refreshDevBtn) el.refreshDevBtn.disabled = !authed;
    if (el.prevBtn) el.prevBtn.disabled = !authed;
    if (el.playPauseBtn) el.playPauseBtn.disabled = !authed;
    if (el.nextBtn) el.nextBtn.disabled = !authed;
    el.queueNowBtn.disabled = !(authed && tracks.length);
    if (authed) {
      setStatus("Connected to Spotify! Pick a playlist or tap ▶ Play below.");
      loadDevices();
    }
  }

  async function loadDevices() {
    if (!el.deviceSelect || !tokens) return;
    try {
      const data = await spFetch("/me/player/devices");
      const devs = (data && data.devices) || [];
      if (!devs.length) {
        el.deviceSelect.innerHTML = `<option value="">Open Spotify app once (no active device)</option>`;
        return;
      }
      el.deviceSelect.innerHTML = devs.map((d) =>
        `<option value="${esc(d.id)}"${d.is_active ? " selected" : ""}>${d.is_active ? "● " : ""}${esc(d.name)} (${esc(d.type)})</option>`
      ).join("");
    } catch (_) {}
  }

  function deviceQuery() {
    const id = el.deviceSelect && el.deviceSelect.value;
    return id ? `?device_id=${encodeURIComponent(id)}` : "";
  }

  function getBridgeVolGain() {
    const v = el.bridgeVolInput ? Number(el.bridgeVolInput.value) : 90;
    return Math.max(0.3, Math.min(1.2, (isNaN(v) ? 90 : v) / 100));
  }

  function openSpotifyDeepLink(trackUri) {
    const url = trackUri && trackUri.startsWith("spotify:") ? trackUri : "spotify:";
    if (isNative && nativeAuth && nativeAuth.openAuthUrl) {
      nativeAuth.openAuthUrl({ url }).catch(() => { window.location.href = url; });
    } else {
      window.location.href = url;
    }
  }

  async function playSpotifyUri(uri = null, idx = 0) {
    try {
      const devData = await spFetch("/me/player/devices").catch(() => null);
      const devs = (devData && devData.devices) || [];
      if (el.deviceSelect && devs.length) {
        el.deviceSelect.innerHTML = devs.map((d) =>
          `<option value="${esc(d.id)}"${d.is_active ? " selected" : ""}>${d.is_active ? "● " : ""}${esc(d.name)} (${esc(d.type)})</option>`
        ).join("");
      }
      // If Android killed Spotify completely (0 active devices), wake it directly via spotify: deep link!
      if (!devs.length) {
        openSpotifyDeepLink(uri || (tracks[0] && tracks[0].uri) || "spotify:");
        if (el.queueLog) {
          el.queueLog.textContent = "Opening Spotify app to wake playback (no active device yet) — then return & tap ▶!";
        }
        return;
      }
      const chosenId = (el.deviceSelect && el.deviceSelect.value) || devs[0].id;
      const q = chosenId ? `?device_id=${encodeURIComponent(chosenId)}` : "";

      // Step 1: Ensure the target device is activated first
      if (!devs.some((d) => d.id === chosenId && d.is_active)) {
        try {
          await spFetch("/me/player", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ device_ids: [chosenId], play: false })
          });
          await sleep(250);
        } catch (_) {}
      }

      // Step 2: Try context_uri + offset, fallback to direct { uris: [uri] } if Spotify rejects context!
      const attempts = [];
      if (selectedPlaylistId && uri && uri.startsWith("spotify:track:")) {
        attempts.push({ context_uri: `spotify:playlist:${selectedPlaylistId}`, offset: { uri } });
      }
      if (uri && uri.startsWith("spotify:track:")) {
        attempts.push({ uris: [uri] });
      }
      if (selectedPlaylistId && !uri) {
        attempts.push({ context_uri: `spotify:playlist:${selectedPlaylistId}` });
      }
      let lastErr = null;
      for (const payload of attempts) {
        try {
          await spFetch(`/me/player/play${q}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
          });
          spIsPlaying = true;
          if (el.playPauseBtn) el.playPauseBtn.textContent = "⏸ Pause";
          if (el.queueLog) el.queueLog.textContent = `▶ Playing on ${devs.find((d) => d.id === chosenId)?.name || "Spotify"}!`;
          startPolling();
          return;
        } catch (e) {
          lastErr = e;
        }
      }
      // Step 3: Last-resort resume without body
      await spFetch(`/me/player/play${q}`, { method: "PUT" });
      spIsPlaying = true;
      if (el.playPauseBtn) el.playPauseBtn.textContent = "⏸ Pause";
      if (el.queueLog) el.queueLog.textContent = "▶ Resumed Spotify playback!";
      startPolling();
    } catch (e) {
      if (el.queueLog) {
        el.queueLog.textContent = `Play failed (${e.message}). Opening Spotify app to wake it…`;
      }
      openSpotifyDeepLink(uri || "spotify:");
    }
  }

  async function toggleSpotifyPlayPause() {
    try {
      if (spIsPlaying) {
        await spFetch(`/me/player/pause${deviceQuery()}`, { method: "PUT" });
        spIsPlaying = false;
        if (el.playPauseBtn) el.playPauseBtn.textContent = "▶ Play";
        if (el.queueLog) el.queueLog.textContent = "⏸ Spotify paused.";
      } else {
        const pb = await spFetch("/me/player").catch(() => null);
        if (pb && pb.item) {
          await spFetch(`/me/player/play${deviceQuery()}`, { method: "PUT" });
          spIsPlaying = true;
          if (el.playPauseBtn) el.playPauseBtn.textContent = "⏸ Pause";
          if (el.queueLog) el.queueLog.textContent = `▶ Resumed "${pb.item.name}".`;
          startPolling();
        } else {
          const first = tracks[0];
          await playSpotifyUri(first ? first.uri : null, 0);
        }
      }
    } catch (e) {
      if (el.queueLog) el.queueLog.textContent = `Playback error: ${e.message} (open Spotify once in background).`;
    }
  }

  async function pingGpuServer() {
    const base = getServerBase();
    if (el.gpuStatus) el.gpuStatus.textContent = `Checking ${base}…`;
    try {
      const r = await fetchWithTimeout(`${base}/api/status`, { method: "GET" }, 3500);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const st = await r.json();
      if (el.gpuStatus) {
        el.gpuStatus.style.color = "#6ee7b7";
        el.gpuStatus.textContent = `✓ 8K Server live (${st.corpus_8k_ready ? "7,999 songs indexed" : "no index"} · ${st.cuda ? st.gpu : "CPU"})`;
      }
      return true;
    } catch (e) {
      if (el.gpuStatus) {
        el.gpuStatus.style.color = "#fca5a5";
        el.gpuStatus.textContent = `✗ Cannot reach ${base} (${e.message}). Install v1.8 APK if mixed content is blocked, or check PC Wi-Fi IP.`;
      }
      return false;
    }
  }

  async function loadPlaylists() {
    setStatus("Checking Spotify account & User Management…");
    let acctTag = "";
    try {
      const me = await spFetch("/me");
      if (me) {
        const tier = String(me.product || "unknown").toUpperCase();
        acctTag = `${me.display_name || me.id || "Account"} (${tier}) · `;
        if (tier !== "PREMIUM") {
          setStatus(`⚠ Signed in as ${me.display_name || me.id} (${tier}). Spotify Free cannot use /me/player queue controls — playlists only.`);
        }
      }
    } catch (e) {
      setStatus(`Account / User Management check failed: ${e.message}`);
      return;
    }
    setStatus(`${acctTag}Loading your Spotify playlists…`);
    try {
      const data = await spFetch("/me/playlists?limit=40");
      const items = (data && data.items) || [];
      el.playlistSelect.innerHTML = items.map((p) => {
        const tot = (p.items && p.items.total != null) ? p.items.total : ((p.tracks && p.tracks.total) || 0);
        return `<option value="${p.id}">${p.name} (${tot})</option>`;
      }).join("") || `<option value="">No playlists found</option>`;
      setStatus(`${acctTag}Loaded ${items.length} playlists — pick one & tap Load.`);
    } catch (e) {
      setStatus(`${acctTag}Playlist error: ${e.message}`);
    }
  }

  async function enrichWithReccoBeats(list) {
    let okCount = 0;
    for (let i = 0; i < list.length; i += 40) {
      const slice = list.slice(i, i + 40);
      const ids = slice.map((t) => t.id).join(",");
      try {
        const r = await fetch(`https://api.reccobeats.com/v1/audio-features?ids=${encodeURIComponent(ids)}`);
        if (!r.ok) continue;
        const data = await r.json();
        const rows = Array.isArray(data) ? data : (data.content || []);
        const byId = new Map();
        rows.forEach((f) => {
          const m = String(f.href || f.id || "").match(/([A-Za-z0-9]{22})/);
          if (m) byId.set(m[1], f);
          if (f.id) byId.set(f.id, f);
        });
        slice.forEach((t) => {
          const f = byId.get(t.id);
          if (!f) return;
          const bpm = Number(f.tempo || t.bpm);
          const energy = f.energy != null ? Number(f.energy) : t.features.energy;
          const dance = f.danceability != null ? Number(f.danceability) : t.features.danceability;
          const val = f.valence != null ? Number(f.valence) : 0.5;
          const keyIdx = (f.key != null && f.key >= 0 && f.key <= 11) ? f.key : -1;
          const camelot = keyIdx >= 0 ? (f.mode === 0 ? KEY_TO_CAM_MIN[keyIdx] : KEY_TO_CAM_MAJ[keyIdx]) : t.camelot;
          const effCad = bpm < 105 ? bpm * 2 : bpm;
          const intensity = 0.55 * energy + 0.30 * Math.max(0, Math.min(1, (effCad - 135) / 50)) + 0.15 * dance;
          t.bpm = Math.round(bpm * 10) / 10;
          t.camelot = camelot;
          t.zone = intensity < 0.34 ? 1 : (intensity < 0.50 ? 2 : (intensity < 0.66 ? 3 : (intensity < 0.81 ? 4 : 5)));
          t.features = {
            energy, danceability: dance,
            runability: Math.min(0.96, 0.5 * dance + 0.5 * energy),
            valence: val,
            acousticness: f.acousticness != null ? Number(f.acousticness) : 0.25,
            instrumentalness: f.instrumentalness != null ? Number(f.instrumentalness) : 0.15,
            speechiness: f.speechiness != null ? Number(f.speechiness) : 0.06,
            loudness: f.loudness != null ? Number(f.loudness) : -8
          };
          t.enriched = true;
          okCount++;
        });
      } catch (_) {}
    }
    return okCount;
  }

  function esc(s) {
    return String(s || "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  async function ensureCorpusLoaded() {
    if (corpusCache) return corpusCache;
    const [pkR, brR] = await Promise.all([
      fetch("./offline_pack.json"),
      fetch("./offline_bridges.json")
    ]);
    if (!pkR.ok || !brR.ok) throw new Error("Offline corpus JSON missing");
    const pk = await pkR.json();
    const br = await brR.json();
    corpusCache = { tracks: pk.tracks || [], bridges: br.bridges || {} };
    return corpusCache;
  }

  function renderFullPlaylist() {
    if (!el.plWrap || !el.plList) return;
    if (!tracks.length) { el.plWrap.style.display = "none"; return; }
    el.plWrap.style.display = "block";
    if (el.plCount) el.plCount.textContent = `Full Playlist (${tracks.length} songs · ${enrichedCount} enriched)`;
    if (el.plSortBtn) el.plSortBtn.textContent = sortMode === "ai" ? "Order: AI Ranked" : "Order: Playlist";

    let rows;
    if (sortMode === "ai" && window.SoundBridgeRun && window.SoundBridgeRun.rankTracks) {
      const curObj = tracks.find((t) => t.id === currentPlayingId) || null;
      const ranked = window.SoundBridgeRun.rankTracks(tracks, new Set(), curObj, getLivePlan());
      rows = ranked.map((r) => ({ track: r.track, score: Math.round(r.score) }));
    } else {
      rows = tracks.map((t) => ({ track: t, score: null }));
    }

    el.plList.innerHTML = rows.map((row, idx) => {
      const t = row.track;
      const isNow = t.id === currentPlayingId;
      const isPlayed = playedUris.has(t.uri);
      const ePct = Math.round(((t.features && t.features.energy) || 0) * 100);
      const badge = isNow ? "▶" : (isPlayed ? "✓" : String(idx + 1));
      const scTxt = row.score != null ? ` · Fit ${row.score}` : "";
      const enrTxt = t.enriched ? "✓" : "~";
      const bg = isNow ? "border-color:#1db954;background:rgba(29,185,84,0.12);" : "";
      return `<div class="q-item" style="display:flex;align-items:center;gap:6px;padding:6px 8px;${bg}">`
        + `<span style="min-width:18px;font-size:0.7rem;opacity:0.85;">${badge}</span>`
        + `<div style="flex:1;min-width:0;">`
        + `<div style="font-size:0.74rem;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(t.title)}</div>`
        + `<div style="font-size:0.66rem;opacity:0.78;">${enrTxt} ${t.bpm} BPM · ${esc(t.camelot)} · Z${t.zone} · E${ePct}%${scTxt}</div>`
        + `</div>`
        + `<button type="button" class="btn btn-sm" data-sp-play="${esc(t.uri)}" style="padding:2px 6px;font-size:0.64rem;background:#1db954;color:#052e16;border:none;font-weight:800;" title="Play in Spotify now">▶</button>`
        + `<button type="button" class="btn btn-sm" data-cm-a="${esc(t.id)}" style="padding:2px 6px;font-size:0.64rem;" title="Set as Corpus Match Song A">A</button>`
        + `<button type="button" class="btn btn-sm" data-cm-b="${esc(t.id)}" style="padding:2px 6px;font-size:0.64rem;" title="Set as Corpus Match Song B">B</button>`
        + `<button type="button" class="btn btn-sm" data-sp-q="${esc(t.id)}" style="padding:2px 6px;font-size:0.64rem;" title="Queue in Spotify">+Q</button>`
        + `</div>`;
    }).join("");

    el.plList.querySelectorAll("[data-sp-play]").forEach((btn) => {
      btn.addEventListener("click", () => playSpotifyUri(btn.getAttribute("data-sp-play")));
    });

    el.plList.querySelectorAll("[data-cm-a]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (el.cmSongA) el.cmSongA.value = btn.getAttribute("data-cm-a");
        if (el.cmDetails) el.cmDetails.open = true;
      });
    });
    el.plList.querySelectorAll("[data-cm-b]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (el.cmSongB) el.cmSongB.value = btn.getAttribute("data-cm-b");
        if (el.cmDetails) el.cmDetails.open = true;
      });
    });
    el.plList.querySelectorAll("[data-sp-q]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const t = tracks.find((x) => x.id === btn.getAttribute("data-sp-q"));
        if (!t) return;
        try {
          await spFetch(`/me/player/queue?uri=${encodeURIComponent(t.uri)}`, { method: "POST" });
          playedUris.add(t.uri);
          if (el.queueLog) el.queueLog.textContent = `✓ Queued "${t.title}" (${t.bpm} BPM · ${t.camelot})`;
          renderFullPlaylist();
        } catch (e) {
          if (el.queueLog) el.queueLog.textContent = `Queue failed: ${e.message}`;
        }
      });
    });
  }

  function populateCorpusSelectors() {
    if (!el.cmSongA || !el.cmSongB) return;
    const opts = tracks.map((t, i) => `<option value="${esc(t.id)}">${i + 1}. ${esc(t.title.slice(0, 34))} (${t.bpm} BPM · ${esc(t.camelot)})</option>`).join("");
    el.cmSongA.innerHTML = opts || `<option value="">Song A…</option>`;
    el.cmSongB.innerHTML = opts || `<option value="">Song B…</option>`;
    el.cmSongA.disabled = tracks.length < 2;
    el.cmSongB.disabled = tracks.length < 2;
    if (el.cmRunBtn) el.cmRunBtn.disabled = tracks.length < 2;
    if (el.cmSearch8kBtn) el.cmSearch8kBtn.disabled = tracks.length < 2;
    if (tracks.length >= 2) {
      el.cmSongA.value = currentPlayingId || tracks[0].id;
      const other = tracks.find((t) => t.id !== el.cmSongA.value);
      if (other) el.cmSongB.value = other.id;
    }
  }

  async function inspectMatchedBridge(idx) {
    const match = activeMatches[idx];
    if (!match || !window.SoundBridgeCorpusMatcher) return;
    activeMatchIdx = idx;
    if (el.cmStatus) el.cmStatus.textContent = `Decoding real MP3 time-series for corpus #${match.key}…`;
    try {
      const res = await window.SoundBridgeCorpusMatcher.analyzeMatchedCorpusBridge(match);
      if (el.cmCanvas) {
        el.cmCanvas.style.display = "block";
        window.SoundBridgeCorpusMatcher.drawTimeSeriesCanvas(el.cmCanvas, res.tsA, res.tsBr, res.tsB);
      }
      const m = res.metrics;
      const verdictCol = match.verdict === "Strong" ? "#34d399" : (match.verdict === "Partial" ? "#fbbf24" : "#f87171");
      if (el.cmMetrics) {
        el.cmMetrics.innerHTML =
          `<b>Match #${idx + 1}:</b> <span style="color:${verdictCol};font-weight:700;">${match.score}% (${match.verdict})</span> — Corpus <b>${esc(match.ca.title.slice(0, 20))} → ${esc(match.cb.title.slice(0, 20))}</b><br>` +
          `<b>Spotify Δ:</b> ΔBPM ${match.spDeltaBpm >= 0 ? "+" : ""}${match.spDeltaBpm}, ΔE ${match.spDeltaE >= 0 ? "+" : ""}${match.spDeltaE} · ` +
          `<b>Corpus Δ:</b> ΔBPM ${match.cDeltaBpm >= 0 ? "+" : ""}${match.cDeltaBpm}, ΔE ${match.cDeltaE >= 0 ? "+" : ""}${match.cDeltaE}<br>` +
          `<b>Feature Fit:</b> Tempo ${match.breakdown.tempo}% · Key ${match.breakdown.harmonic}% · Energy/Slope ${match.breakdown.energySlope}% · Texture ${match.breakdown.texture}% · Mood ${match.breakdown.moodLoud}%<br>` +
          `<b>Real Audio Time-Series:</b> Tail ${m.tailSlopeDbPerSec >= 0 ? "+" : ""}${m.tailSlopeDbPerSec} dB/s (${m.tailProfile}) → Bridge ${m.bridgeSlopeDbPerSec >= 0 ? "+" : ""}${m.bridgeSlopeDbPerSec} dB/s → Head ${m.headSlopeDbPerSec >= 0 ? "+" : ""}${m.headSlopeDbPerSec} dB/s (${m.headProfile})<br>` +
          `<b>Seam Continuity:</b> Jumps ${m.seamJumpADb >= 0 ? "+" : ""}${m.seamJumpADb} / ${m.seamJumpBDb >= 0 ? "+" : ""}${m.seamJumpBDb} dB · Bass ${m.bassContinuityPct}% · Brightness Δ ${m.centroidShiftHz} Hz · Onset ${m.onsetContinuityPct}% · Energy Ret ${m.energyRetentionPct}%` +
          (match.verdict === "Weak" ? `<br><span style="color:#fca5a5;">⚠ Weak corpus match: using a different song's bridge here will likely feel like an unrelated bumper. Spotify native 5–8s Crossfade is cleaner.</span>` : "");
      }
      if (el.cmAudio) {
        el.cmAudio.src = match.bridge.audio_url;
        el.cmAudio.style.display = "block";
      }
      if (el.cmPlayBtn) el.cmPlayBtn.disabled = false;
      if (el.cmStatus) el.cmStatus.textContent = `Analyzed real waveform of ${match.bridge.audio_url} (${match.bridge.duration_sec}s) · Tap ▶ Preview Bridge to listen!`;
    } catch (e) {
      if (el.cmStatus) el.cmStatus.textContent = `Time-series analysis failed: ${e.message}`;
    }
  }

  function getServerBase() {
    try { return (localStorage.getItem("soundbridge_gpu_server_v1") || "http://192.168.68.103:8000").replace(/\/+$/, ""); }
    catch (_) { return "http://192.168.68.103:8000"; }
  }

  function setBridgeStatus(msg) {
    if (el.bridgeStatus) el.bridgeStatus.textContent = msg;
  }

  function getBridgeFadeSec() {
    const v = el.bridgeFadeInput ? Number(el.bridgeFadeInput.value) : 1.8;
    return Math.max(0.6, Math.min(3.2, isNaN(v) ? 1.8 : v));
  }

  function ensureBridgeCtx() {
    if (!bridgeCtx || bridgeCtx.state === "closed") {
      const AC = window.AudioContext || window.webkitAudioContext;
      bridgeCtx = new AC();
    }
    if (bridgeCtx.state === "suspended") {
      bridgeCtx.resume().catch(() => {});
    }
    return bridgeCtx;
  }

  async function setSpotifyVolumeSafe(pct) {
    if (!spVolumeAllowed) return false;
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    try {
      await spFetch(`/me/player/volume?volume_percent=${clamped}`, { method: "PUT" });
      return true;
    } catch (e) {
      const msg = String((e && e.message) || "");
      if (msg.indexOf("403") >= 0 || msg.toLowerCase().indexOf("volume") >= 0 || msg.toLowerCase().indexOf("disallowed") >= 0) {
        spVolumeAllowed = false;
        setBridgeStatus("Spotify Android blocks remote volume API — using Bridge Volume slider + AI filter swell + timed pause/next (enable Spotify 5s Crossfade too).");
      }
      return false;
    }
  }

  async function fetchWithTimeout(url, opts, ms) {
    const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
    try {
      return await fetch(url, ctrl ? { ...opts, signal: ctrl.signal } : opts);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function prepareBridgeForPair(forTrackId, spA, spB) {
    if (!spA || !spB || spA.id === spB.id) return null;
    if (preparingForTrackId === forTrackId) return null;
    if (preparedBridge && preparedBridge.forTrackId === forTrackId) return preparedBridge;
    preparingForTrackId = forTrackId;
    try {
      setBridgeStatus(`⏳ Preloading bridge for ${spA.title.slice(0, 18)} → ${spB.title.slice(0, 18)}…`);
    let bridgeUrl = null;
    let label = "";
    let score = 0;
    let source = "offline";
    let bridgeBpmA = 0;
    let bridgeBpmB = 0;
    let aiDecision = { ok: false, backend: "none", tool: "bass_swap_eq", policyScore: null };

    // Always invoke REAL ON-DEVICE AI (Native C++ ORT PolicyRanker + DirectorNet inside APK!)
    const AI = window.SoundBridgeOnDeviceAI;
    if (AI && AI.pickBridgeToolOnDevice) {
      try {
        aiDecision = await AI.pickBridgeToolOnDevice(spA, spB);
        if (el.aiStatus && aiDecision.ok) {
          el.aiStatus.textContent = `🧠 AI (${aiDecision.backend}): Policy ${aiDecision.policyScore != null ? aiDecision.policyScore : "?"}/100 · Director→${aiDecision.tool}`;
        }
      } catch (_) {}
    }

    // 1. DEFAULT: Match Spotify A ENDING -> Corpus C_A tail & Spotify B BEGINNING -> Corpus C_B head
    //    (real-time BPM + Camelot + AST-527 genre + seam metrics), then run the EXACT SAME RTX 4060 HTDemucs bridge!
    const mode = (el.bridgeModeSelect && el.bridgeModeSelect.value) || "pair_htdemucs_8k";
    const base = getServerBase();
    const plName = (el.playlistSelect && el.playlistSelect.selectedOptions && el.playlistSelect.selectedOptions[0])
      ? el.playlistSelect.selectedOptions[0].textContent : "";
    const songAPayload = { ...spA, genre_hint: plName };
    const songBPayload = { ...spB, genre_hint: plName };
    let offline8kBest = null;
    if (mode === "song_8k") {
      try {
        const cr = await fetchWithTimeout(`${base}/api/corpus_bridge_song_8k`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ song_a: songAPayload, song_b: songBPayload, dur_sec: 8.0, top_k: 5, pick_index: 0 })
        }, 6500);
        if (cr && cr.ok) {
          const cData = await cr.json();
          if (cData && cData.audio_url && cData.selected) {
            bridgeUrl = /^https?:\/\//i.test(cData.audio_url) ? cData.audio_url : `${base}${cData.audio_url}`;
            label = `${cData.selected.title} [${cData.selected.genre || "mixed"} · ${cData.selected.grade || ""}] (${cData.selected.bpm} BPM · ${cData.selected.camelot})`;
            score = cData.selected.score;
            bridgeBpmA = Number(cData.selected.bpm || spA.bpm || 120);
            bridgeBpmB = bridgeBpmA;
            source = "8k_song";
            lastBridgeMeta = {
              index_a: cData.selected.index_a_proxy,
              index_m: cData.selected.index,
              index_b: cData.selected.index_b_proxy,
              title_m: cData.selected.title,
              score: cData.selected.score,
              grade: cData.selected.grade,
              genre: cData.selected.genre,
              why_good: (cData.selected.diagnostics && cData.selected.diagnostics.why_good) || [],
              why_bad: (cData.selected.diagnostics && cData.selected.diagnostics.why_bad) || []
            };
          }
        }
      } catch (_) {}
    } else {
      try {
        const sr = await fetchWithTimeout(`${base}/api/corpus_search_8k`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ song_a: songAPayload, song_b: songBPayload, top_k: 1 })
        }, 4500);
        if (sr && sr.ok) {
          const sData = await sr.json();
          const best8k = sData && sData.matches && sData.matches[0];
          if (best8k && best8k.path_a && best8k.path_b) {
            setBridgeStatus(`Matched ${best8k.title_a} [${best8k.genre_a}] → ${best8k.title_b} [${best8k.genre_b}] (${best8k.score}% ${best8k.grade}) — rendering HTDemucs GPU bridge…`);
            const br = await fetchWithTimeout(`${base}/api/corpus_bridge_8k`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ path_a: best8k.path_a, path_b: best8k.path_b })
            }, 26000);
            if (br && br.ok) {
              const bData = await br.json();
              if (bData && bData.audio_url) {
                bridgeUrl = /^https?:\/\//i.test(bData.audio_url) ? bData.audio_url : `${base}${bData.audio_url}`;
                label = `${best8k.title_a} [${best8k.genre_a || "?"}] → ${best8k.title_b} [${best8k.genre_b || "?"}]`;
                score = best8k.score;
                bridgeBpmA = Number(bData.bpm_a || best8k.bpm_a || spA.bpm || 120);
                bridgeBpmB = Number(bData.bpm_b || best8k.bpm_b || spB.bpm || 120);
                source = "8k_gpu";
                lastBridgeMeta = {
                  index_a: best8k.index_a,
                  index_m: best8k.index_a,
                  index_b: best8k.index_b,
                  title_m: `${best8k.title_a}→${best8k.title_b}`,
                  score: best8k.score,
                  grade: best8k.grade,
                  genre: `${best8k.genre_a}→${best8k.genre_b}`,
                  why_good: best8k.why_good || [],
                  why_bad: best8k.why_bad || []
                };
              }
            }
          }
        }
      } catch (_) {}
    }

    // 2. If away from home Wi-Fi (PC server unreachable), STILL run offline 8K match to show best FMA track.
    //    NEVER silently play the 5-song demo bridges unless user explicitly checked that fallback!
    const allowDemo = !!(el.allowDemoFallbackChk && el.allowDemoFallbackChk.checked);
    if (!bridgeUrl && window.SoundBridgeCorpusMatcher) {
      if (window.SoundBridgeCorpusMatcher.findOffline8kBridgeSongs) {
        try {
          const om = await window.SoundBridgeCorpusMatcher.findOffline8kBridgeSongs(spA, spB, 1);
          offline8kBest = om && om.matches && om.matches[0];
        } catch (_) {}
      }
      if (!allowDemo) {
        setBridgeStatus(
          offline8kBest
            ? `✗ 8K server ${base} unreachable (best match: ${offline8kBest.title} ${offline8kBest.score}%). Tap Ping above — skipped 5-song demo so Spotify crossfades cleanly.`
            : `✗ 8K server ${base} unreachable — tap Ping above (or install v1.8 APK).`
        );
        return null;
      }
      try {
        const corp = await ensureCorpusLoaded();
        const matches = window.SoundBridgeCorpusMatcher.matchPairToCorpus(spA, spB, corp.tracks, corp.bridges);
        const top = matches && matches[0];
        if (top && top.bridge && top.bridge.audio_url) {
          bridgeUrl = top.bridge.audio_url;
          label = offline8kBest
            ? `PC offline (8K #1: ${offline8kBest.title} ${offline8kBest.score}%) · playing ${top.ca.title.slice(0, 10)}→${top.cb.title.slice(0, 10)}`
            : `${top.ca.title.slice(0, 14)}→${top.cb.title.slice(0, 14)}`;
          score = offline8kBest ? offline8kBest.score : top.score;
          source = "offline_5";
        }
      } catch (_) {}
    }

    if (!bridgeUrl) {
      setBridgeStatus("No bridge asset available — Spotify will handle normal crossfade.");
      return null;
    }

    try {
      const ctx = ensureBridgeCtx();
      const resp = await fetch(bridgeUrl);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const ab = await resp.arrayBuffer();
      const buffer = await ctx.decodeAudioData(ab.slice(0));
      // Beat-tempo match rate glide (clamped ±5% so zero chipmunk distortion, locks bridge tempo to Spotify A→B!)
      const bestRate = (targetBpm, curBpm) => {
        if (!targetBpm || !curBpm) return 1.0;
        const cands = [curBpm, curBpm * 2, curBpm * 0.5];
        const closest = cands.reduce((p, c) => Math.abs(Math.log2(targetBpm / c)) < Math.abs(Math.log2(targetBpm / p)) ? c : p);
        return Math.max(0.95, Math.min(1.05, targetBpm / closest));
      };
      const rateA = bestRate(spA.bpm, bridgeBpmA || spA.bpm);
      const rateB = bestRate(spB.bpm, bridgeBpmB || spB.bpm);
      preparedBridge = { forTrackId, spA, nextTrack: spB, buffer, label, score, source, rateA, rateB, aiTool: aiDecision.tool, aiBackend: aiDecision.backend };
      setBridgeStatus(`✓ Ready (${source === "8k_song" ? "8K Song" : (source === "8k_gpu" ? "8K GPU" : "Offline")} ${score}% · ${aiDecision.tool} · rate ${rateA.toFixed(2)}→${rateB.toFixed(2)}x): ${label}`);
      return preparedBridge;
    } catch (e) {
      setBridgeStatus(`Bridge decode skipped (${e.message}) — using Spotify crossfade.`);
      return null;
    }
    } finally {
      if (preparingForTrackId === forTrackId) preparingForTrackId = null;
    }
  }

  async function executeBridgeHandoff(prep, origVol, isManualTest = false) {
    if (!prep || !prep.buffer || handoffBusy) return false;
    handoffBusy = true;
    // Lock immediately so NO polling tick can ever double-fire on this track!
    if (prep.forTrackId) lastBridgedForTrackId = prep.forTrackId;
    const safeVol = (origVol != null && origVol >= 15) ? Math.min(100, Math.round(origVol)) : 80;
    const fadeSec = getBridgeFadeSec();
    const fadeMs = Math.round(fadeSec * 1000);
    const durSec = Math.max(3.0, prep.buffer.duration);
    const durMs = Math.round(durSec * 1000);
    let srcNode = null;
    let gainNode = null;
    let pausedTrackId = null;

    try {
      // Safety gate before starting: confirm Spotify is STILL playing Song A (never cut Song B!)
      if (!isManualTest) {
        const checkA = await spFetch("/me/player").catch(() => null);
        if (!checkA || !checkA.item || !checkA.is_playing || checkA.item.id !== prep.forTrackId) {
          setBridgeStatus("Track already moved on — skipped bridge so next song plays cleanly.");
          preparedBridge = null;
          return false;
        }
      }

      const ctx = ensureBridgeCtx();
      srcNode = ctx.createBufferSource();
      srcNode.buffer = prep.buffer;
      const now = ctx.currentTime;
      const rA = prep.rateA || 1.0, rB = prep.rateB || 1.0;
      srcNode.playbackRate.setValueAtTime(rA, now);
      srcNode.playbackRate.linearRampToValueAtTime(rB, now + durSec);

      // Apply REAL On-Device DirectorNet DSP tool live via Web Audio BiquadFilterNode!
      const filterNode = ctx.createBiquadFilter();
      if (prep.aiTool === "filter_sweep" || prep.aiTool === "hybrid_neural_eq") {
        filterNode.type = "lowpass";
        filterNode.Q.value = 1.4;
        filterNode.frequency.setValueAtTime(900, now);
        filterNode.frequency.exponentialRampToValueAtTime(14000, now + durSec * 0.45);
        filterNode.frequency.exponentialRampToValueAtTime(1200, now + durSec);
      } else if (prep.aiTool === "reverb_wash") {
        filterNode.type = "highpass";
        filterNode.Q.value = 0.7;
        filterNode.frequency.setValueAtTime(260, now);
        filterNode.frequency.exponentialRampToValueAtTime(60, now + durSec * 0.5);
        filterNode.frequency.exponentialRampToValueAtTime(280, now + durSec);
      } else {
        filterNode.type = "lowshelf";
        filterNode.frequency.value = 180;
        filterNode.gain.setValueAtTime(-6, now);
        filterNode.gain.linearRampToValueAtTime(1.5, now + durSec * 0.5);
        filterNode.gain.linearRampToValueAtTime(-5, now + durSec);
      }

      gainNode = ctx.createGain();
      const volScale = getBridgeVolGain();
      const nPts = 32;
      const fadeInCurve = new Float32Array(nPts);
      const fadeOutCurve = new Float32Array(nPts);
      for (let i = 0; i < nPts; i++) {
        const u = i / (nPts - 1);
        fadeInCurve[i] = Math.sin(0.5 * Math.PI * u) * volScale;
        fadeOutCurve[i] = Math.cos(0.5 * Math.PI * u) * volScale;
      }
      // Prefer trained MobileStemDJNet 16-curve neural automation directly on device!
      const mdj = window.SoundBridgeMobileDJ;
      let usedMdj = false;
      if (mdj && mdj.ready && mdj.predictCurves) {
        try {
          const env = mdj.buildMetaEnvelope(prep.spA || {}, prep.nextTrack || {});
          const curves = mdj.predictCurves(env);
          if (curves && curves.length) {
            const chain = mdj.applyCurvesToWebAudio(ctx, srcNode, ctx.destination, now, durSec, curves, volScale);
            gainNode = chain.gain;
            usedMdj = true;
          }
        } catch (_) {}
      }
      if (!usedMdj) {
        gainNode.gain.setValueAtTime(0.001, now);
        gainNode.gain.setValueCurveAtTime(fadeInCurve, now, Math.min(fadeSec, durSec * 0.35));
        srcNode.connect(filterNode);
        filterNode.connect(gainNode);
        gainNode.connect(ctx.destination);
      }
      srcNode.start(now);

      setBridgeStatus(`🎛 Bridging (${usedMdj ? "MobileStemDJNet" : (prep.aiTool || "eq")} · ${rA.toFixed(2)}→${rB.toFixed(2)}x · ${prep.score}%)…`);

      // Overlap Step 1: Let bridge swell IN for ~0.8–1.2s while ducking Spotify (only if allowed!)
      if (spVolumeAllowed) {
        const duckSteps = [0.62, 0.34, 0.12];
        const stepWait = Math.max(120, Math.floor(Math.min(fadeMs, 1200) / duckSteps.length));
        for (const mult of duckSteps) {
          setSpotifyVolumeSafe(safeVol * mult);
          await sleep(stepWait);
        }
      } else {
        await sleep(Math.min(fadeMs, 950));
      }

      // Overlap Step 2: Re-verify Spotify is STILL on Song A before pausing (ZERO random Song B pauses!)
      const prePause = await spFetch("/me/player").catch(() => null);
      if (prePause && prePause.item && prePause.item.id === prep.forTrackId && prePause.is_playing) {
        try {
          await spFetch(`/me/player/pause${deviceQuery()}`, { method: "PUT" });
          pausedTrackId = prep.forTrackId;
        } catch (_) {}
      }

      // Wait through core transition until fade-out overlap window
      const midWait = Math.max(800, durMs - Math.min(fadeMs, 1800) - 1400);
      await sleep(midWait);

      // Overlap Step 3: Advance to Song B safely — NEVER double-skip if Spotify already moved!
      setBridgeStatus(`🎛 Resuming "${prep.nextTrack ? prep.nextTrack.title.slice(0, 22) : "next track"}"…`);
      const preNext = await spFetch("/me/player").catch(() => null);
      if (preNext && preNext.item && preNext.item.id === prep.forTrackId) {
        await spFetch(`/me/player/next${deviceQuery()}`, { method: "POST" }).catch(() => {});
      } else if (preNext && !preNext.is_playing) {
        await spFetch(`/me/player/play${deviceQuery()}`, { method: "PUT" }).catch(() => {});
      } else if (!preNext && pausedTrackId) {
        await spFetch(`/me/player/next${deviceQuery()}`, { method: "POST" }).catch(() => {});
      }

      const outStart = ctx.currentTime;
      const outDur = Math.min(fadeSec, 2.0);
      try {
        gainNode.gain.cancelScheduledValues(outStart);
        gainNode.gain.setValueCurveAtTime(fadeOutCurve, outStart, outDur);
      } catch (_) {}

      if (spVolumeAllowed) {
        const riseSteps = [0.38, 0.68, 1.0];
        const riseWait = Math.max(120, Math.floor((outDur * 1000) / riseSteps.length));
        for (const mult of riseSteps) {
          await sleep(riseWait);
          setSpotifyVolumeSafe(safeVol * mult);
        }
      } else {
        await sleep(Math.round(outDur * 1000));
      }

      preparedBridge = null;
      setBridgeStatus(`✓ Bridged into "${prep.nextTrack ? prep.nextTrack.title.slice(0, 24) : "next"}"!`);
      if (lastBridgeMeta && el.voteRow) {
        el.voteRow.style.display = "flex";
        if (el.voteLabel) el.voteLabel.textContent = `Rate ${lastBridgeMeta.title_m} (${lastBridgeMeta.score}% ${lastBridgeMeta.grade || ""}):`;
        sendBridgeFeedback(100, false, null);
      }
      return true;
    } catch (e) {
      setBridgeStatus(`Bridge handoff error: ${e.message}`);
      return false;
    } finally {
      try { if (srcNode) srcNode.stop(ctxTimeSafe(bridgeCtx) + 0.05); } catch (_) {}
      if (spVolumeAllowed) await setSpotifyVolumeSafe(safeVol);
      handoffBusy = false;
    }
  }

  async function sendBridgeFeedback(listenPct, skipped, vote) {
    if (!lastBridgeMeta) return;
    const body = { ...lastBridgeMeta, listen_pct: listenPct, skipped: !!skipped, vote: vote || null };
    try {
      const r = await fetchWithTimeout(`${getServerBase()}/api/bridge_feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      }, 3000);
      if (r && r.ok && vote && el.voteLabel) {
        el.voteLabel.textContent = `✓ Saved "${vote}" feedback — feeds next retrain!`;
      }
    } catch (_) {
      const q = loadJson("soundbridge_fb_queue_v1") || [];
      q.push(body);
      saveJson("soundbridge_fb_queue_v1", q.slice(-40));
      if (vote && el.voteLabel) el.voteLabel.textContent = `Saved "${vote}" locally (syncs on Wi-Fi).`;
    }
  }

  function ctxTimeSafe(c) {
    try { return c ? c.currentTime : 0; } catch (_) { return 0; }
  }

  let active8kMatches = [];
  let active8kSpMeta = null;

  async function build8kGpuBridge(idx) {
    const m = active8kMatches[idx];
    if (!m) return;
    const base = getServerBase();
    if (el.cmStatus) el.cmStatus.textContent = `Building real RTX 4060 HTDemucs bridge for ${m.title_a} → ${m.title_b}… (~5–10s first time)`;
    if (el.cmPlayBtn) el.cmPlayBtn.disabled = true;
    try {
      const r = await fetch(`${base}/api/corpus_bridge_8k`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path_a: m.path_a, path_b: m.path_b })
      });
      const br = await r.json();
      if (!r.ok) throw new Error(br.error || `HTTP ${r.status}`);
      const ts = br.timeseries;
      if (ts && el.cmCanvas && window.SoundBridgeCorpusMatcher) {
        el.cmCanvas.style.display = "block";
        window.SoundBridgeCorpusMatcher.drawTimeSeriesCanvas(el.cmCanvas, ts.tsA, ts.tsBr, ts.tsB);
      }
      const tm = (ts && ts.metrics) || {};
      const verdictCol = m.verdict === "Strong" ? "#34d399" : (m.verdict === "Good" ? "#6ee7b7" : (m.verdict === "Partial" ? "#fbbf24" : "#f87171"));
      if (el.cmMetrics) {
        const goodTxt = (m.why_good || []).length ? `<br><span style="color:#6ee7b7;">✓ ${m.why_good.map(esc).join(" · ")}</span>` : "";
        const badTxt = (m.why_bad || []).length ? `<br><span style="color:#fca5a5;">⚠ ${m.why_bad.map(esc).join(" · ")}</span>` : "";
        el.cmMetrics.innerHTML =
          `<b>8K Pair #${idx + 1}:</b> <span style="color:${verdictCol};font-weight:700;">${m.score}% (${m.grade || m.verdict})</span> — <b>${esc(m.title_a)} [${esc(m.genre_a || "?")}] → ${esc(m.title_b)} [${esc(m.genre_b || "?")}]</b><br>` +
          `<b>Ending→Head Fit:</b> A_end ${m.breakdown.match_a}% · B_start ${m.breakdown.match_b}% · Genre ${m.breakdown.genre_fit != null ? m.breakdown.genre_fit : "?"}% · ΔBPM/ΔE ${m.breakdown.delta_fit}% · Seam TS ${m.breakdown.seam_ts}%<br>` +
          `<b>HTDemucs Bridge:</b> ${br.bpm_a}→${br.bpm_b} BPM · ${esc(br.key_a)}→${esc(br.key_b)} · Fit ${br.camelot_fit} · ${br.duration_sec}s (${esc(br.strategy)})<br>` +
          `<b>Real Audio Time-Series:</b> Tail ${tm.tailSlopeDbPerSec >= 0 ? "+" : ""}${tm.tailSlopeDbPerSec} dB/s (${tm.tailProfile}) → Bridge ${tm.bridgeSlopeDbPerSec >= 0 ? "+" : ""}${tm.bridgeSlopeDbPerSec} dB/s → Head ${tm.headSlopeDbPerSec >= 0 ? "+" : ""}${tm.headSlopeDbPerSec} dB/s (${tm.headProfile})<br>` +
          `<b>Seam Continuity:</b> Jumps ${tm.seamJumpADb >= 0 ? "+" : ""}${tm.seamJumpADb} / ${tm.seamJumpBDb >= 0 ? "+" : ""}${tm.seamJumpBDb} dB · Bass ${tm.bassContinuityPct}% · Brightness Δ ${tm.centroidShiftHz} Hz · Onset ${tm.onsetContinuityPct}% · Energy Ret ${tm.energyRetentionPct}%` +
          goodTxt + badTxt +
          (active8kSpMeta ? `<br><span style="opacity:0.78;">Searched ${active8kSpMeta.corpus_count.toLocaleString()} songs (${(active8kSpMeta.possible_pairs / 1e6).toFixed(1)}M pairs) in ${active8kSpMeta.search_ms} ms.</span>` : "");
      }
      if (el.cmAudio) {
        const fullAudio = /^https?:\/\//i.test(br.audio_url) ? br.audio_url : `${base}${br.audio_url}`;
        el.cmAudio.src = fullAudio;
        el.cmAudio.style.display = "block";
      }
      if (el.cmPlayBtn) el.cmPlayBtn.disabled = false;
      if (el.cmStatus) el.cmStatus.textContent = `✓ Real HTDemucs GPU bridge ready (${br.duration_sec}s) · Tap ▶ Preview to listen!`;
    } catch (e) {
      if (el.cmStatus) el.cmStatus.textContent = `8K GPU bridge failed: ${e.message}`;
    }
  }

  async function runServerCorpusSearch8k() {
    const idA = el.cmSongA && el.cmSongA.value;
    const idB = el.cmSongB && el.cmSongB.value;
    const spA = tracks.find((t) => t.id === idA);
    const spB = tracks.find((t) => t.id === idB);
    if (!spA || !spB || spA.id === spB.id) {
      if (el.cmStatus) el.cmStatus.textContent = "Pick two different Spotify songs (A and B).";
      return;
    }
    const base = getServerBase();
    if (el.cmSearch8kBtn) el.cmSearch8kBtn.disabled = true;
    const mode = (el.bridgeModeSelect && el.bridgeModeSelect.value) || "pair_htdemucs_8k";
    const plName = (el.playlistSelect && el.playlistSelect.selectedOptions && el.playlistSelect.selectedOptions[0])
      ? el.playlistSelect.selectedOptions[0].textContent : "";
    const songAPayload = { ...spA, genre_hint: plName };
    const songBPayload = { ...spB, genre_hint: plName };

    if (mode === "song_8k") {
      if (el.cmStatus) el.cmStatus.textContent = `Finding best single 8K bridge song M (A→M→B) on ${base}…`;
      try {
        const pickClip = async (pickIdx) => {
          const r = await fetchWithTimeout(`${base}/api/corpus_bridge_song_8k`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ song_a: spA, song_b: spB, dur_sec: 8.0, top_k: 5, pick_index: pickIdx })
          }, 8000);
          const data = await r.json();
          if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
          const sel = data.selected;
          if (el.cmMatchesList) {
            el.cmMatchesList.innerHTML = (data.matches || []).map((m, i) =>
              `<div class="q-item" data-c8s-pick="${i}" style="cursor:pointer;padding:6px 8px;display:flex;justify-content:space-between;align-items:center;${i === pickIdx ? "border-color:#0ea5e9;background:rgba(14,165,233,0.12);" : ""}">`
              + `<div style="min-width:0;flex:1;">`
              + `<div style="font-size:0.73rem;font-weight:700;">#${i + 1} ${esc(m.title)} (${m.arc})</div>`
              + `<div style="font-size:0.65rem;opacity:0.78;">${m.bpm} BPM · ${esc(m.camelot)} · Δ${m.d_db >= 0 ? "+" : ""}${m.d_db} dB · A:${m.breakdown.bpm_a_fit}% B:${m.breakdown.bpm_b_fit}%</div>`
              + `</div>`
              + `<span style="font-size:0.72rem;font-weight:800;color:${m.verdict === "Strong" ? "#34d399" : (m.verdict === "Good" ? "#6ee7b7" : (m.verdict === "Partial" ? "#fbbf24" : "#f87171"))};">${m.score}%</span>`
              + `</div>`
            ).join("");
            el.cmMatchesList.querySelectorAll("[data-c8s-pick]").forEach((row) => {
              row.addEventListener("click", () => pickClip(Number(row.getAttribute("data-c8s-pick"))));
            });
          }
          if (data.timeseries && el.cmCanvas && window.SoundBridgeCorpusMatcher) {
            el.cmCanvas.style.display = "block";
            window.SoundBridgeCorpusMatcher.drawTimeSeriesCanvas(el.cmCanvas, data.timeseries, data.timeseries, data.timeseries);
          }
          if (el.cmMetrics && sel) {
            const b = sel.breakdown || {};
            const dg = sel.diagnostics || {};
            const tagsTxt = Array.isArray(sel.top_tags) && sel.top_tags.length ? ` · Tags: ${sel.top_tags.map(esc).join(", ")}` : "";
            const goodTxt = (dg.why_good || []).length ? `<br><span style="color:#6ee7b7;">✓ ${dg.why_good.map(esc).join(" · ")}</span>` : "";
            const badTxt = (dg.why_bad || []).length ? `<br><span style="color:#fca5a5;">⚠ ${dg.why_bad.map(esc).join(" · ")}</span>` : "";
            el.cmMetrics.innerHTML =
              `<b>8K Bridge #${pickIdx + 1}:</b> <b>${sel.score}% (${sel.grade || sel.verdict})</b> — <b>${esc(sel.title)}</b> [${esc(sel.genre || "mixed")}${tagsTxt}] (${sel.bpm} BPM · ${esc(sel.camelot)} · ${sel.arc})<br>` +
              `<b>A→M:</b> BPM ${b.bpm_a_fit}% · Key ${b.key_a_fit}% · E ${b.energy_a_fit}% | <b>M→B:</b> BPM ${b.bpm_b_fit}% · Key ${b.key_b_fit}% · E ${b.energy_b_fit}%<br>` +
              `<b>Genre &amp; Arc:</b> Genre ${b.genre_fit != null ? b.genre_fit : "?"}% · Arc ${b.trajectory}% · Texture ${b.texture}% · ${data.start_sec}s–${(data.start_sec + data.duration_sec).toFixed(1)}s` +
              goodTxt + badTxt +
              `<br><span style="opacity:0.78;">${data.ranker_v2_enabled ? "BridgeRankerV2 NN" : "AST+DSP"} · ${data.inferred_genre_a || "?"}→${esc(sel.genre || "?")}→${data.inferred_genre_b || "?"} · ${data.corpus_count.toLocaleString()} songs in ${data.search_ms} ms.</span>`;
          }
          if (el.cmAudio) {
            el.cmAudio.src = /^https?:\/\//i.test(data.audio_url) ? data.audio_url : `${base}${data.audio_url}`;
            el.cmAudio.style.display = "block";
          }
          if (el.cmPlayBtn) el.cmPlayBtn.disabled = false;
          if (el.cmStatus) el.cmStatus.textContent = `✓ Real 8K bridge song ready (${data.duration_sec}s from ${sel.title}) · Tap ▶ Preview!`;
        };
        await pickClip(0);
        return;
      } catch (e) {
        if (window.SoundBridgeCorpusMatcher && window.SoundBridgeCorpusMatcher.findOffline8kBridgeSongs) {
          try {
            const om = await window.SoundBridgeCorpusMatcher.findOffline8kBridgeSongs(spA, spB, 5);
            if (el.cmMatchesList) {
              el.cmMatchesList.innerHTML = (om.matches || []).map((m, i) =>
                `<div class="q-item" style="padding:6px 8px;display:flex;justify-content:space-between;align-items:center;">`
                + `<div style="min-width:0;flex:1;"><div style="font-size:0.73rem;font-weight:700;">#${i + 1} ${esc(m.title)} (${m.arc})</div>`
                + `<div style="font-size:0.65rem;opacity:0.78;">${m.bpm} BPM · ${esc(m.camelot)} · Δ${m.d_db >= 0 ? "+" : ""}${m.d_db} dB</div></div>`
                + `<span style="font-size:0.72rem;font-weight:800;color:#6ee7b7;">${m.score}%</span></div>`
              ).join("");
            }
            if (el.cmStatus) el.cmStatus.textContent = `✓ Offline 8K search (${om.search_ms} ms) — connect to PC Wi-Fi to hear FMA clip.`;
            return;
          } catch (_) {}
        }
        if (el.cmStatus) el.cmStatus.textContent = `8K bridge search failed: ${e.message}`;
        return;
      } finally {
        if (el.cmSearch8kBtn) el.cmSearch8kBtn.disabled = tracks.length < 2;
      }
    }

    if (el.cmStatus) el.cmStatus.textContent = `Searching all 8,002 songs on ${base}…`;
    try {
      const r = await fetch(`${base}/api/corpus_search_8k`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ song_a: songAPayload, song_b: songBPayload, top_k: 5 })
      });
      const res = await r.json();
      if (!r.ok) throw new Error(res.error || `HTTP ${r.status}`);
      active8kSpMeta = res;
      active8kMatches = res.matches || [];
      if (!active8kMatches.length) {
        if (el.cmStatus) el.cmStatus.textContent = "No matches found in 8K corpus.";
        return;
      }
      if (el.cmMatchesList) {
        el.cmMatchesList.innerHTML = active8kMatches.map((m, i) =>
          `<div class="q-item" data-c8k-pick="${i}" style="cursor:pointer;padding:6px 8px;display:flex;justify-content:space-between;align-items:center;">`
          + `<div style="min-width:0;flex:1;">`
          + `<div style="font-size:0.73rem;font-weight:700;">#${i + 1} ${esc(m.title_a)} → ${esc(m.title_b)}</div>`
          + `<div style="font-size:0.65rem;opacity:0.78;">${m.bpm_a}→${m.bpm_b} BPM · ${esc(m.camelot_a)}→${esc(m.camelot_b)} · ${m.tail_profile}→${m.head_profile} · TS ${m.breakdown.seam_ts}%</div>`
          + `</div>`
          + `<span style="font-size:0.72rem;font-weight:800;color:${m.verdict === "Strong" ? "#34d399" : (m.verdict === "Good" ? "#6ee7b7" : (m.verdict === "Partial" ? "#fbbf24" : "#f87171"))};">${m.score}%</span>`
          + `</div>`
        ).join("");
        el.cmMatchesList.querySelectorAll("[data-c8k-pick]").forEach((row) => {
          row.addEventListener("click", () => build8kGpuBridge(Number(row.getAttribute("data-c8k-pick"))));
        });
      }
      await build8kGpuBridge(0);
    } catch (e) {
      // Seamless Airplane Mode fallback: search ALL 7,999 indexed songs directly on the phone!
      if (window.SoundBridgeCorpusMatcher && window.SoundBridgeCorpusMatcher.searchOffline8kPairs) {
        try {
          const off = await window.SoundBridgeCorpusMatcher.searchOffline8kPairs(spA, spB, 5);
          active8kSpMeta = off;
          active8kMatches = off.matches || [];
          if (el.cmMatchesList) {
            el.cmMatchesList.innerHTML = active8kMatches.map((m, i) =>
              `<div class="q-item" style="padding:6px 8px;display:flex;justify-content:space-between;align-items:center;">`
              + `<div style="min-width:0;flex:1;">`
              + `<div style="font-size:0.73rem;font-weight:700;">#${i + 1} ${esc(m.title_a)} → ${esc(m.title_b)}</div>`
              + `<div style="font-size:0.65rem;opacity:0.78;">${m.bpm_a}→${m.bpm_b} BPM · ${esc(m.camelot_a)}→${esc(m.camelot_b)} · ${m.tail_profile}→${m.head_profile} · TS ${m.breakdown.seam_ts}%</div>`
              + `</div>`
              + `<span style="font-size:0.72rem;font-weight:800;color:${m.verdict === "Strong" ? "#34d399" : (m.verdict === "Good" ? "#6ee7b7" : (m.verdict === "Partial" ? "#fbbf24" : "#f87171"))};">${m.score}%</span>`
              + `</div>`
            ).join("");
          }
          const top = active8kMatches[0];
          if (el.cmMetrics && top) {
            el.cmMetrics.innerHTML =
              `<b>Offline 8K Match #1:</b> <b>${top.score}% (${top.verdict})</b> — ${esc(top.title_a)} → ${esc(top.title_b)}<br>` +
              `<b>Node Fit:</b> A ${top.breakdown.match_a}% · B ${top.breakdown.match_b}% · ΔBPM/ΔE ${top.breakdown.delta_fit}% · Seam TS ${top.breakdown.seam_ts}%<br>` +
              `<b>Seam TS:</b> RMS Δ ${top.breakdown.rms_jump_db >= 0 ? "+" : ""}${top.breakdown.rms_jump_db} dB · Bass ${top.breakdown.bass_cont}% · Bright Δ ${top.breakdown.brightness_shift_hz} Hz · Onset ${top.breakdown.onset_cont}%<br>` +
              `<span style="opacity:0.78;">Searched ${off.corpus_count.toLocaleString()} songs OFFLINE on-device in ${off.search_ms} ms. Tap "Offline 5-Song" to hear playable bridges without Wi-Fi, or connect to PC Wi-Fi to render FMA GPU audio.</span>`;
          }
          if (el.cmStatus) el.cmStatus.textContent = `✓ Offline 8K search complete (${off.search_ms} ms) — PC GPU server unreachable for FMA WAV render.`;
          return;
        } catch (_) {}
      }
      if (el.cmStatus) el.cmStatus.textContent = `8K search failed (${e.message}). Connect to PC Wi-Fi or use Offline 5-Song.`;
    } finally {
      if (el.cmSearch8kBtn) el.cmSearch8kBtn.disabled = tracks.length < 2;
    }
  }

  async function runCorpusMatch() {
    if (!window.SoundBridgeCorpusMatcher) {
      if (el.cmStatus) el.cmStatus.textContent = "corpus_matcher.js not loaded yet — reload app.";
      return;
    }
    const idA = el.cmSongA && el.cmSongA.value;
    const idB = el.cmSongB && el.cmSongB.value;
    const spA = tracks.find((t) => t.id === idA);
    const spB = tracks.find((t) => t.id === idB);
    if (!spA || !spB || spA.id === spB.id) {
      if (el.cmStatus) el.cmStatus.textContent = "Pick two different Spotify songs (A and B).";
      return;
    }
    if (el.cmStatus) el.cmStatus.textContent = "Matching against 20 offline corpus bridges…";
    try {
      const corp = await ensureCorpusLoaded();
      activeMatches = window.SoundBridgeCorpusMatcher.matchPairToCorpus(spA, spB, corp.tracks, corp.bridges);
      if (!activeMatches.length) {
        if (el.cmStatus) el.cmStatus.textContent = "No corpus bridges available.";
        return;
      }
      if (el.cmMatchesList) {
        el.cmMatchesList.innerHTML = activeMatches.slice(0, 3).map((m, i) =>
          `<div class="q-item" data-cm-pick="${i}" style="cursor:pointer;padding:6px 8px;display:flex;justify-content:space-between;align-items:center;">`
          + `<div style="min-width:0;flex:1;">`
          + `<div style="font-size:0.73rem;font-weight:700;">#${i + 1} ${esc(m.ca.title.slice(0, 18))} → ${esc(m.cb.title.slice(0, 18))}</div>`
          + `<div style="font-size:0.65rem;opacity:0.78;">${m.bridge.bpm_a}→${m.bridge.bpm_b} BPM · ${esc(m.bridge.key_a)}→${esc(m.bridge.key_b)} · ΔE ${m.cDeltaE >= 0 ? "+" : ""}${m.cDeltaE}</div>`
          + `</div>`
          + `<span style="font-size:0.72rem;font-weight:800;color:${m.verdict === "Strong" ? "#34d399" : (m.verdict === "Partial" ? "#fbbf24" : "#f87171")};">${m.score}%</span>`
          + `</div>`
        ).join("");
        el.cmMatchesList.querySelectorAll("[data-cm-pick]").forEach((elRow) => {
          elRow.addEventListener("click", () => inspectMatchedBridge(Number(elRow.getAttribute("data-cm-pick"))));
        });
      }
      await inspectMatchedBridge(0);
    } catch (e) {
      if (el.cmStatus) el.cmStatus.textContent = `Corpus match failed: ${e.message}`;
    }
  }

  async function loadSelectedPlaylistTracks() {
    const pid = el.playlistSelect.value;
    if (!pid) return;
    selectedPlaylistId = pid;
    setStatus("Loading full playlist (all pages)…");
    try {
      // Spotify 2026 Web API renamed /playlists/{id}/tracks -> /playlists/{id}/items (old /tracks returns 403!).
      let nextPath = `/playlists/${pid}/items?limit=100&additional_types=track`;
      let useFallbackTracks = false;
      const allItems = [];
      let page = 0;
      while (nextPath && page < 10) {
        page++;
        let data;
        try {
          data = await spFetch(nextPath);
        } catch (e1) {
          if (page === 1 && !useFallbackTracks && String(e1.message || "").indexOf("404") >= 0) {
            useFallbackTracks = true;
            data = await spFetch(`/playlists/${pid}/tracks?limit=100&additional_types=track`);
          } else {
            throw e1;
          }
        }
        if (!data) break;
        const pageItems = data.items || [];
        allItems.push(...pageItems);
        if (data.next && typeof data.next === "string") {
          const idx = data.next.indexOf("/v1/");
          nextPath = idx >= 0 ? data.next.slice(idx + 3) : null;
        } else {
          nextPath = null;
        }
      }
      tracks = []; playedUris.clear(); lastQueuedForTrackId = null;
      allItems.forEach((it, idx) => {
        const tr = it && (it.item || it.track);
        if (!tr || !tr.id || !tr.uri || tr.is_local || tr.type === "episode") return;
        const estE = 0.35 + ((idx * 0.19) % 0.55);
        tracks.push({
          id: tr.id, uri: tr.uri,
          title: `${tr.name} — ${(tr.artists && tr.artists[0] && tr.artists[0].name) || ""}`.trim(),
          bpm: 120 + ((idx * 7) % 32),
          zone: Math.max(1, Math.min(5, Math.round(1 + estE * 4))),
          camelot: ["8A", "8B", "9A", "7A", "7B"][idx % 5],
          features: { energy: estE, danceability: 0.68, runability: 0.70, loudness: -8 },
          tags: [], enriched: false
        });
      });
      renderFullPlaylist();
      setStatus(`Loaded ${tracks.length} songs — enriching BPM/key/energy via ReccoBeats…`);
      enrichedCount = await enrichWithReccoBeats(tracks);
      el.queueNowBtn.disabled = !tracks.length;
      renderFullPlaylist();
      populateCorpusSelectors();
      saveJson(LAST_PL_KEY, { tracks, enrichedCount, savedAt: Date.now() });
      setStatus(
        enrichedCount > 0
          ? `Ready! ${tracks.length} songs (${enrichedCount} with real BPM/key/energy) · Turn on Spotify 5-8s Crossfade!`
          : `Ready! ${tracks.length} songs (ReccoBeats offline — estimated order)`
      );
      startPolling();
    } catch (e) {
      setStatus(`Track load failed: ${e.message}`);
    }
  }

  function getLivePlan() {
    if (window.SoundBridgeLiveState) return window.SoundBridgeLiveState().plan;
    return { desiredZone: 3, desiredEnergy: 0.62, desiredCadence: 168, gap: 0, motivationPct: 50, actionMode: "hold", status: "Steady" };
  }

  async function queueBestNext(curTrackId = null, curTrackObj = null) {
    if (!tracks.length) return;
    if (playedUris.size >= tracks.length) playedUris.clear();
    const R = window.SoundBridgeRun;
    const AI = window.SoundBridgeOnDeviceAI;
    const plan = getLivePlan();
    const unused = tracks.filter((t) => !playedUris.has(t.uri) && t.id !== curTrackId);
    const pool = unused.length ? unused : tracks;
    const ranked = R.rankTracks(pool, new Set(), curTrackObj, plan);
    if (!ranked.length) return;

    // Re-rank top 6 candidates with our REAL PolicyRanker neural net for smoothest Spotify Crossfade!
    let best = ranked[0];
    let policyScore = null;
    if (AI && AI.scorePairMetadata && curTrackObj) {
      let bestCombined = -1e9;
      for (const cand of ranked.slice(0, 6)) {
        try {
          const ps = await AI.scorePairMetadata(curTrackObj, cand.track);
          if (ps != null) {
            const comb = 0.65 * cand.score + 0.35 * ps;
            if (comb > bestCombined) { bestCombined = comb; best = cand; policyScore = ps; }
          }
        } catch (_) {}
      }
    }

    const pick = best.track;
    // Mark queued BEFORE await so overlapping ticks never double-queue!
    if (curTrackId) lastQueuedForTrackId = curTrackId;
    try {
      await spFetch(`/me/player/queue?uri=${encodeURIComponent(pick.uri)}`, { method: "POST" });
      playedUris.add(pick.uri);
      const aiTxt = policyScore != null ? ` · Policy AI ${policyScore}/100` : "";
      const keyTxt = curTrackObj && curTrackObj.camelot ? ` · ${curTrackObj.camelot}→${pick.camelot}` : ` · ${pick.camelot}`;
      if (el.queueLog) {
        el.queueLog.textContent = `✓ Queued "${pick.title}"${aiTxt} · ${pick.bpm} BPM${keyTxt} · Mot ${plan.motivationPct}%`;
      }
      renderFullPlaylist();
      if (el.autoBridgeChk && el.autoBridgeChk.checked && curTrackObj && curTrackId) {
        prepareBridgeForPair(curTrackId, curTrackObj, pick);
      }
    } catch (e) {
      if (curTrackId && lastQueuedForTrackId === curTrackId) lastQueuedForTrackId = null;
      if (el.queueLog) el.queueLog.textContent = `Queue failed: ${e.message}`;
    }
  }

  function startPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (!tokens || !tracks.length || handoffBusy || pollInFlight) return;
      pollInFlight = true;
      try {
        const pb = await spFetch("/me/player");
        if (!pb || !pb.item) {
          if (el.nowText) el.nowText.textContent = "Spotify idle — tap ▶ Play or open Spotify app";
          if (el.testBridgeBtn) el.testBridgeBtn.disabled = true;
          return;
        }
        if (el.testBridgeBtn) el.testBridgeBtn.disabled = false;
        spIsPlaying = !!pb.is_playing;
        if (el.playPauseBtn) el.playPauseBtn.textContent = spIsPlaying ? "⏸ Pause" : "▶ Play";
        const remainMs = Math.max(0, pb.item.duration_ms - pb.progress_ms);
        const remainSec = Math.round(remainMs / 1000);
        const curVol = (pb.device && pb.device.volume_percent != null) ? pb.device.volume_percent : 80;
        if (el.nowText) el.nowText.textContent = `Playing: ${pb.item.name} (${remainSec}s left · vol ${curVol}%)`;
        const changed = currentPlayingId !== pb.item.id;
        currentPlayingId = pb.item.id;
        playedUris.add(pb.item.uri);
        if (changed) renderFullPlaylist();
        const curObj = tracks.find((t) => t.id === pb.item.id) || {
          id: pb.item.id, title: pb.item.name, bpm: 124, camelot: "8A",
          features: { energy: 0.72, danceability: 0.72, acousticness: 0.2, valence: 0.5, loudness: -8 }
        };
        // Stage 1: Pre-queue & start 8K bridge prep ONCE well in advance (38s left!)
        if (el.autoToggle && el.autoToggle.checked && pb.is_playing && remainSec <= 38 && remainSec > 8 && lastQueuedForTrackId !== pb.item.id) {
          await queueBestNext(pb.item.id, curObj);
        }
        // Stage 2: Trigger ONLY if the bridge is ACTUALLY pre-decoded & ready (NEVER pause late or cut Song B!)
        const triggerLeadMs = Math.max(4200, Math.round(getBridgeFadeSec() * 1000) + 2200);
        if (el.autoBridgeChk && el.autoBridgeChk.checked && pb.is_playing && remainMs <= triggerLeadMs && remainMs >= 1200 && lastBridgedForTrackId !== pb.item.id) {
          if (preparedBridge && preparedBridge.forTrackId === pb.item.id) {
            await executeBridgeHandoff(preparedBridge, curVol, false);
          } else {
            lastBridgedForTrackId = pb.item.id;
            setBridgeStatus("Bridge still rendering — skipped cleanly so Spotify transitions without pausing!");
          }
        }
      } catch (_) {
      } finally {
        pollInFlight = false;
      }
    }, 1000);
  }

  el.connectBtn.addEventListener("click", startLogin);
  el.disconnectBtn.addEventListener("click", () => {
    tokens = null; tracks = []; playedUris.clear(); saveJson(TOK_KEY, null);
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    syncAuthUI(); setStatus("Disconnected from Spotify.");
  });
  el.loadTracksBtn.addEventListener("click", loadSelectedPlaylistTracks);
  if (el.refreshDevBtn) el.refreshDevBtn.addEventListener("click", loadDevices);
  if (el.openAppBtn) el.openAppBtn.addEventListener("click", () => openSpotifyDeepLink("spotify:"));
  if (el.bridgeVolInput) {
    const syncV = () => { if (el.bridgeVolVal) el.bridgeVolVal.textContent = `${el.bridgeVolInput.value}%`; };
    el.bridgeVolInput.addEventListener("input", syncV);
    syncV();
  }
  // Initialize & display real On-Device AI + MobileStemDJNet status immediately!
  setTimeout(async () => {
    const AI = window.SoundBridgeOnDeviceAI;
    const mdj = window.SoundBridgeMobileDJ;
    let mdjOk = false;
    if (mdj && mdj.init) { mdjOk = await mdj.init(); }
    if (AI && AI.init) {
      await AI.init((msg) => { if (el.aiStatus) el.aiStatus.textContent = msg; });
      if (el.aiStatus && AI.ready) {
        el.aiStatus.textContent = `🧠 On-Device AI Ready: ${AI.backend} · Policy + Director${mdjOk ? " + MobileStemDJNet" : ""}`;
      }
    }
  }, 800);
  if (el.playPauseBtn) el.playPauseBtn.addEventListener("click", toggleSpotifyPlayPause);
  if (el.prevBtn) el.prevBtn.addEventListener("click", async () => {
    try { await spFetch(`/me/player/previous${deviceQuery()}`, { method: "POST" }); } catch (e) { if (el.queueLog) el.queueLog.textContent = `Prev failed: ${e.message}`; }
  });
  if (el.nextBtn) el.nextBtn.addEventListener("click", async () => {
    try { await spFetch(`/me/player/next${deviceQuery()}`, { method: "POST" }); } catch (e) { if (el.queueLog) el.queueLog.textContent = `Next failed: ${e.message}`; }
  });
  if (el.gpuUrlInput) el.gpuUrlInput.value = getServerBase();
  if (el.gpuSaveBtn) el.gpuSaveBtn.addEventListener("click", () => {
    const val = (el.gpuUrlInput.value || "").trim().replace(/\/+$/, "");
    if (!val) return;
    try { localStorage.setItem("soundbridge_gpu_server_v1", val); } catch (_) {}
    pingGpuServer();
  });
  if (el.gpuPingBtn) el.gpuPingBtn.addEventListener("click", pingGpuServer);
  if (el.voteGoodBtn) el.voteGoodBtn.addEventListener("click", () => sendBridgeFeedback(100, false, "good"));
  if (el.voteBadBtn) el.voteBadBtn.addEventListener("click", () => sendBridgeFeedback(30, true, "bad"));
  setTimeout(() => pingGpuServer(), 1200);
  el.queueNowBtn.addEventListener("click", () => {
    const curObj = currentPlayingId ? tracks.find((t) => t.id === currentPlayingId) || null : null;
    queueBestNext(currentPlayingId, curObj);
  });
  if (el.bridgeFadeInput) {
    const prefs = loadJson(PREFS_KEY) || {};
    if (prefs.fadeSec != null) el.bridgeFadeInput.value = String(prefs.fadeSec);
    if (el.autoBridgeChk && prefs.autoBridge != null) el.autoBridgeChk.checked = !!prefs.autoBridge;
    const syncFadeUI = () => {
      if (el.bridgeFadeVal) el.bridgeFadeVal.textContent = `${getBridgeFadeSec().toFixed(1)}s`;
      saveJson(PREFS_KEY, { fadeSec: getBridgeFadeSec(), autoBridge: !!(el.autoBridgeChk && el.autoBridgeChk.checked) });
    };
    el.bridgeFadeInput.addEventListener("input", syncFadeUI);
    if (el.autoBridgeChk) el.autoBridgeChk.addEventListener("change", syncFadeUI);
    syncFadeUI();
  }
  if (el.testBridgeBtn) {
    el.testBridgeBtn.addEventListener("click", async () => {
      if (handoffBusy || !tracks.length) return;
      ensureBridgeCtx();
      try {
        const pb = await spFetch("/me/player");
        if (!pb || !pb.item) { setBridgeStatus("Start playing a song in Spotify first!"); return; }
        const curObj = tracks.find((t) => t.id === pb.item.id) || {
          id: pb.item.id, title: pb.item.name, bpm: 124, camelot: "8A",
          features: { energy: 0.72, danceability: 0.72, acousticness: 0.2, valence: 0.5, loudness: -8 }
        };
        const nextObj = tracks.find((t) => !playedUris.has(t.uri) && t.id !== pb.item.id) || tracks.find((t) => t.id !== pb.item.id) || tracks[0];
        const curVol = (pb.device && pb.device.volume_percent != null) ? pb.device.volume_percent : 80;
        await spFetch(`/me/player/queue?uri=${encodeURIComponent(nextObj.uri)}`, { method: "POST" });
        const p = await prepareBridgeForPair(pb.item.id, curObj, nextObj);
        if (p) await executeBridgeHandoff(p, curVol, true);
      } catch (e) {
        setBridgeStatus(`Test handoff failed: ${e.message}`);
      }
    });
  }
  if (el.plSortBtn) {
    el.plSortBtn.addEventListener("click", () => {
      sortMode = sortMode === "ai" ? "playlist" : "ai";
      renderFullPlaylist();
    });
  }
  if (el.cmSearch8kBtn) el.cmSearch8kBtn.addEventListener("click", runServerCorpusSearch8k);
  if (el.cmRunBtn) el.cmRunBtn.addEventListener("click", runCorpusMatch);
  if (el.cmPlayBtn && el.cmAudio) {
    el.cmPlayBtn.addEventListener("click", () => {
      if (!el.cmAudio.src) return;
      if (el.cmAudio.paused) el.cmAudio.play().catch(() => {});
      else el.cmAudio.pause();
    });
  }

  const savedCid = cleanClientId(localStorage.getItem(CID_KEY) || DEFAULT_CLIENT_ID);
  if (savedCid) { try { localStorage.setItem(CID_KEY, savedCid); } catch (_) {} }
  if (el.cidInput) el.cidInput.value = savedCid;
  if (isNative) {
    nativeAuth.addListener("authCallback", (p) => handleRedirectUrl(p && p.url));
    nativeAuth.consumePendingUrl().then((p) => { if (p && p.url) handleRedirectUrl(p.url); }).catch(() => {});
  } else if (window.location.search.indexOf("code=") >= 0) {
    handleRedirectUrl(window.location.href);
  }

  // Restore cached Spotify playlist for offline viewing, AI ranking, & 8K Corpus Lab even in Airplane Mode!
  const cachedPl = loadJson(LAST_PL_KEY);
  if (cachedPl && Array.isArray(cachedPl.tracks) && cachedPl.tracks.length) {
    tracks = cachedPl.tracks;
    enrichedCount = Number(cachedPl.enrichedCount || 0);
    renderFullPlaylist();
    populateCorpusSelectors();
    if (!navigator.onLine) setStatus(`Offline mode: showing cached playlist (${tracks.length} songs).`);
  }

  syncAuthUI();
  if (tokens && tokens.access_token) loadPlaylists();
})();
