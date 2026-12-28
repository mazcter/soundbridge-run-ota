/* SoundBridge Run — Compact Incremental Delta + Native OTA Updater.
 *  - Web/JS/HTML/CSS/AI-weight tweaks download ONLY the changed files (typically 10-50 KB!),
 *    verify every SHA-256, delete stale/removed files, and reload in <0.5s with zero APK reinstall!
 *  - Full APK download triggers ONLY when native Java / Manifest / Gradle / heavy models change.
 */
(function () {
  "use strict";

  const URL_KEY = "soundbridge_update_server_v1";
  const DEFAULT_SERVER = "https://mazcter.github.io/soundbridge-run-ota";

  const el = {
    banner: document.getElementById("updateBanner"),
    bannerText: document.getElementById("updateBannerText"),
    installBtn: document.getElementById("installUpdateBtn"),
    dismissBtn: document.getElementById("dismissUpdateBtn"),
    progWrap: document.getElementById("updateProgWrap"),
    progFill: document.getElementById("updateProgFill"),
    serverInput: document.getElementById("updateServerInput"),
    saveServerBtn: document.getElementById("saveUpdateServerBtn"),
    checkBtn: document.getElementById("checkUpdateBtn"),
    cleanBtn: document.getElementById("cleanCacheBtn"),
    statusText: document.getElementById("updateStatusText"),
    verText: document.getElementById("installedVerText")
  };

  if (!el.banner) return;

  const plugin = (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.AppUpdater) || null;
  let pendingAction = null; // { mode: "delta"|"apk", base, manifest?, meta? }
  let installedNativeCode = 0;
  let installedNativeName = "web";
  let activeWebVersion = 0;
  let activeWebName = "web";

  function getServer() {
    try { return (localStorage.getItem(URL_KEY) || DEFAULT_SERVER).replace(/\/+$/, ""); }
    catch (_) { return DEFAULT_SERVER; }
  }

  function setStatus(msg) {
    if (el.statusText) el.statusText.textContent = msg;
  }

  function fmtBytes(b) {
    if (!b || b <= 0) return "0 KB";
    if (b >= 1e6) return `${(b / 1e6).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(b / 1024))} KB`;
  }

  async function initVersion() {
    if (el.serverInput) el.serverInput.value = getServer();
    if (plugin && plugin.getInstalledVersion) {
      try {
        const info = await plugin.getInstalledVersion();
        installedNativeCode = Number(info.versionCode || 0);
        installedNativeName = info.versionName || "1.0";
        activeWebVersion = Number(info.webVersion || installedNativeCode * 10);
        activeWebName = info.webVersionName || installedNativeName;
        if (el.verText) {
          const ov = info.overlayFiles > 0 ? ` · Delta: ${fmtBytes(info.overlayBytes)} (${info.overlayFiles} files)` : " · Clean base";
          const ck = info.cacheApkBytes > 0 ? ` · Temp APK: ${fmtBytes(info.cacheApkBytes)}` : "";
          el.verText.textContent = `App v${installedNativeName} (native #${installedNativeCode}) · Web v${activeWebName}${ov}${ck}`;
        }
      } catch (_) {}
    } else if (el.verText) {
      el.verText.textContent = "Mode: Browser PWA (auto-refreshes via Service Worker)";
    }

    if (plugin && plugin.addListener) {
      plugin.addListener("downloadProgress", (p) => {
        if (el.progWrap) el.progWrap.style.display = "block";
        if (el.progFill && p.pct >= 0) el.progFill.style.width = `${p.pct}%`;
        el.bannerText.textContent = p.pct >= 0
          ? `Downloading native APK… ${p.pct}% (${p.downloadedMB}/${p.totalMB} MB)`
          : `Downloading native APK… ${p.downloadedMB} MB`;
      });
      plugin.addListener("deltaProgress", (p) => {
        if (el.progWrap) el.progWrap.style.display = "block";
        if (el.progFill) el.progFill.style.width = `${Math.max(5, p.pct || 0)}%`;
        el.bannerText.textContent = `⚡ Updating ${p.done + 1}/${p.total}: ${p.file}`;
      });
    }
  }

  async function fetchJson(url) {
    if (plugin && plugin.checkUpdate) return await plugin.checkUpdate({ url });
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return await r.json();
  }

  async function estimateDelta(remoteFiles) {
    let localFiles = {};
    try {
      if (plugin && plugin.getActiveState) {
        const st = await plugin.getActiveState();
        localFiles = (st && st.files) || {};
      } else {
        const lm = await fetch("./ota_manifest.json", { cache: "no-store" });
        if (lm.ok) { const j = await lm.json(); localFiles = j.files || {}; }
      }
    } catch (_) {}
    let changed = 0, bytes = 0;
    for (const [k, rf] of Object.entries(remoteFiles || {})) {
      const lf = localFiles[k];
      if (!lf || lf.sha256 !== rf.sha256) { changed++; bytes += Number(rf.size || 0); }
    }
    return { changed, bytes };
  }

  async function checkForUpdates(manual = false) {
    const base = getServer();
    if (manual) setStatus(`Checking ${base}…`);
    try {
      // 1. Prefer incremental delta manifest (KB updates!)
      let manifest = null;
      try { manifest = await fetchJson(`${base}/ota_manifest.json?t=${Date.now()}`); } catch (_) {}

      if (manifest && manifest.files && plugin && plugin.syncWebDelta) {
        const remoteNative = Number(manifest.native_version_code || manifest.version_code || 0);
        const remoteWeb = Number(manifest.web_version || 0);
        const remoteWebName = manifest.web_version_name || manifest.version_name || String(remoteWeb);

        if (remoteNative > installedNativeCode) {
          const fullApkUrl = /^https?:\/\//i.test(manifest.apk_url || "")
            ? manifest.apk_url : `${base}${manifest.apk_url || "/SoundBridgeRun.apk"}`;
          pendingAction = { mode: "apk", base, meta: { ...manifest, fullApkUrl } };
          el.banner.style.display = "block";
          el.installBtn.textContent = "Install APK";
          el.bannerText.textContent = `⬆ Native update v${manifest.version_name || remoteNative} (${manifest.apk_size_mb || "?"} MB)${manifest.notes ? " — " + manifest.notes : ""}`;
          setStatus(`Native build #${remoteNative} available on ${base}`);
          return;
        }
        if (remoteWeb > activeWebVersion) {
          const est = await estimateDelta(manifest.files);
          const skippedLog = Array.isArray(manifest.changelog)
            ? manifest.changelog.filter((c) => Number(c.web_version || 0) > activeWebVersion)
            : [];
          const cumTag = skippedLog.length > 1
            ? `Cumulative (${skippedLog.length} updates merged)`
            : "Quick update";
          const noteSummary = skippedLog.length > 1
            ? skippedLog.slice(-3).map((c) => c.notes).filter(Boolean).join(" · ")
            : (manifest.notes || "");
          pendingAction = { mode: "delta", base, manifest };
          el.banner.style.display = "block";
          el.installBtn.textContent = est.bytes > 0 ? `Update (${fmtBytes(est.bytes)})` : "Apply Update";
          el.bannerText.textContent = `⚡ ${cumTag} v${remoteWebName} (${est.changed} file${est.changed === 1 ? "" : "s"}, ${fmtBytes(est.bytes)})${noteSummary ? " — " + noteSummary : ""}`;
          setStatus(`${cumTag}: downloads only final versions of changed files (zero duplicate/skipped downloads).`);
          return;
        }
        pendingAction = null;
        if (manual) {
          el.banner.style.display = "none";
          setStatus(`Up to date (App v${installedNativeName} · Web v${activeWebName})`);
        }
        return;
      }

      // 2. Fallback for legacy /api/app_version servers
      const meta = await fetchJson(`${base}/api/app_version?t=${Date.now()}`);
      const remoteCode = Number(meta.version_code || 0);
      const remoteName = meta.version_name || String(remoteCode);
      if (plugin && remoteCode > installedNativeCode) {
        const fullApkUrl = /^https?:\/\//i.test(meta.apk_url || "")
          ? meta.apk_url : `${base}${meta.apk_url || "/SoundBridgeRun.apk"}`;
        pendingAction = { mode: "apk", base, meta: { ...meta, fullApkUrl } };
        el.banner.style.display = "block";
        el.installBtn.textContent = "Install APK";
        el.bannerText.textContent = `⬆ Update v${remoteName} (${meta.apk_size_mb || "?"} MB)${meta.notes ? " — " + meta.notes : ""}`;
        setStatus(`New build #${remoteCode} found on ${base}`);
      } else if (manual) {
        el.banner.style.display = "none";
        setStatus(plugin ? `Up to date (v${installedNativeName})` : `Server v${remoteName} — refresh browser to update.`);
      }
    } catch (err) {
      if (manual) setStatus(`Cannot reach ${base} (${err.message}). Connect to PC Wi-Fi or set an HTTPS update URL.`);
    }
  }

  if (el.installBtn) {
    el.installBtn.addEventListener("click", async () => {
      if (!pendingAction || !plugin) return;
      el.installBtn.disabled = true;
      if (pendingAction.mode === "delta") {
        el.installBtn.textContent = "Syncing…";
        try {
          const res = await plugin.syncWebDelta({
            baseUrl: pendingAction.base,
            manifest: pendingAction.manifest
          });
          if (el.progFill) el.progFill.style.width = "100%";
          el.bannerText.textContent = `✓ Updated ${res.updatedCount} file(s) (${res.downloadedKB} KB)${res.deletedCount ? `, cleaned ${res.deletedCount} old` : ""} — reloading…`;
          setStatus(`Web v${res.webVersionName} applied! Overlay size: ${res.overlayKB} KB.`);
          setTimeout(() => {
            if (plugin.reloadApp) plugin.reloadApp();
            else location.reload();
          }, 450);
        } catch (err) {
          el.bannerText.textContent = `Delta update failed: ${err.message}`;
          el.installBtn.textContent = "Retry";
          el.installBtn.disabled = false;
        }
        return;
      }

      // Full native APK fallback
      el.installBtn.textContent = "Downloading…";
      try {
        const res = await plugin.downloadAndInstall({
          url: pendingAction.meta.fullApkUrl,
          sha256: pendingAction.meta.apk_sha256 || ""
        });
        if (res && res.needsPermission) {
          el.bannerText.textContent = res.message || "Enable 'Allow from this source', then tap Install APK again.";
        } else {
          el.bannerText.textContent = "Installer opened — tap Update! Temp APK auto-deletes on next launch.";
        }
        el.installBtn.textContent = "Install APK";
        el.installBtn.disabled = false;
      } catch (err) {
        el.bannerText.textContent = `Update failed: ${err.message}`;
        el.installBtn.textContent = "Retry APK";
        el.installBtn.disabled = false;
      }
    });
  }

  if (el.cleanBtn) {
    el.cleanBtn.addEventListener("click", async () => {
      if (!plugin || !plugin.cleanCache) { setStatus("Browser mode: clear site cache in browser settings."); return; }
      try {
        const res = await plugin.cleanCache();
        setStatus(`Cleaned temp files — freed ${res.freedMB || 0} MB!`);
        await initVersion();
      } catch (e) {
        setStatus(`Clean failed: ${e.message}`);
      }
    });
  }

  if (el.dismissBtn) {
    el.dismissBtn.addEventListener("click", () => { el.banner.style.display = "none"; });
  }
  if (el.saveServerBtn) {
    el.saveServerBtn.addEventListener("click", () => {
      const val = (el.serverInput.value || "").trim().replace(/\/+$/, "");
      if (!val) return;
      try { localStorage.setItem(URL_KEY, val); } catch (_) {}
      setStatus(`Saved update source: ${val}`);
      checkForUpdates(true);
    });
  }
  if (el.checkBtn) {
    el.checkBtn.addEventListener("click", () => checkForUpdates(true));
  }

  initVersion().then(() => {
    setTimeout(() => checkForUpdates(false), 1800);
  });
})();
