/* SoundBridge Run — Zero-Dependency OpenStreetMap Slippy-Tile & GPS Canvas Map.
 * - Loads real OpenStreetMap street tiles (tile.openstreetmap.org/{z}/{x}/{y}.png)
 *   with automatic CacheStorage + memory caching for offline re-runs.
 * - Renders sleek Strava-style dark-mode streets underneath your zone-colored
 *   GPS route, live accuracy halo, runner dot, and song-transition pins.
 * - Supports drag-pan, mouse-wheel zoom, Android pinch-zoom, +/−, Recenter & Fit.
 * - Falls back cleanly to a topographic grid whenever offline / uncached.
 */
(function (global) {
  "use strict";

  const TILE_SIZE = 256;
  const TILE_CACHE_NAME = "soundbridge-osm-tiles-v1";
  const MIN_ZOOM = 11;
  const MAX_ZOOM = 18;

  function clamp(v, lo, hi) {
    return Math.max(lo, Math.min(hi, v));
  }

  function lonToWorldX(lon, zoom) {
    return ((lon + 180) / 360) * Math.pow(2, zoom) * TILE_SIZE;
  }

  function latToWorldY(lat, zoom) {
    const rad = (clamp(lat, -85.0511, 85.0511) * Math.PI) / 180;
    return (
      ((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) *
      Math.pow(2, zoom) *
      TILE_SIZE
    );
  }

  function worldXToLon(wx, zoom) {
    return (wx / (Math.pow(2, zoom) * TILE_SIZE)) * 360 - 180;
  }

  function worldYToLat(wy, zoom) {
    const n = Math.PI - (2 * Math.PI * wy) / (Math.pow(2, zoom) * TILE_SIZE);
    return (180 / Math.PI) * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n)));
  }

  class OSMRouteMap {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext("2d");
      this.zoneMeta = opts.zoneMeta || {};
      this.centerLat = opts.lat != null ? opts.lat : 12.9716;
      this.centerLon = opts.lon != null ? opts.lon : 77.5946;
      this.zoom = opts.zoom || 15;
      this.followGps = true;
      this.darkMode = true;
      this.tilesEnabled = true;
      this.route = [];
      this.currentPos = null; // { lat, lon, accuracy }
      this.onFollowChange = opts.onFollowChange || null;

      this.tileImgs = new Map(); // "z/x/y" -> { img, loaded, failed }
      this.tileCache = null;
      if ("caches" in global) {
        caches.open(TILE_CACHE_NAME).then((c) => { this.tileCache = c; }).catch(() => {});
      }

      this.dragging = false;
      this.lastPt = null;
      this.pinchDist = null;
      this.activePointers = new Map();
      this.rafPending = false;
      this._bindEvents();
      this.resize();
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(260, Math.round(rect.width || this.canvas.width || 680));
      const h = Math.max(200, Math.round(rect.height || 300));
      if (this.canvas.width !== Math.round(w * dpr) || this.canvas.height !== Math.round(h * dpr)) {
        this.canvas.width = Math.round(w * dpr);
        this.canvas.height = Math.round(h * dpr);
      }
      this.viewW = w;
      this.viewH = h;
      this.dpr = dpr;
      this.scheduleRender();
    }

    setState(route, currentPos) {
      this.route = route || [];
      this.currentPos = currentPos || null;
      if (this.followGps) {
        if (this.currentPos && isFinite(this.currentPos.lat) && isFinite(this.currentPos.lon)) {
          this.centerLat = this.currentPos.lat;
          this.centerLon = this.currentPos.lon;
        } else if (this.route.length) {
          const last = this.route[this.route.length - 1];
          this.centerLat = last.lat;
          this.centerLon = last.lon;
        }
      }
      this.scheduleRender();
    }

    setCenter(lat, lon, zoom) {
      if (isFinite(lat) && isFinite(lon)) {
        this.centerLat = lat;
        this.centerLon = lon;
      }
      if (zoom != null) this.zoom = clamp(Math.round(zoom), MIN_ZOOM, MAX_ZOOM);
      this.scheduleRender();
    }

    setFollow(on) {
      this.followGps = !!on;
      if (this.onFollowChange) this.onFollowChange(this.followGps);
      if (this.followGps && this.currentPos) {
        this.centerLat = this.currentPos.lat;
        this.centerLon = this.currentPos.lon;
      }
      this.scheduleRender();
    }

    zoomBy(delta) {
      const nz = clamp(this.zoom + delta, MIN_ZOOM, MAX_ZOOM);
      if (nz !== this.zoom) {
        this.zoom = nz;
        this.scheduleRender();
      }
    }

    toggleDarkMode() {
      this.darkMode = !this.darkMode;
      this.scheduleRender();
      return this.darkMode;
    }

    fitRoute() {
      if (!this.route.length) {
        this.setFollow(true);
        return;
      }
      let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
      for (const p of this.route) {
        if (p.lat < minLat) minLat = p.lat;
        if (p.lat > maxLat) maxLat = p.lat;
        if (p.lon < minLon) minLon = p.lon;
        if (p.lon > maxLon) maxLon = p.lon;
      }
      this.centerLat = (minLat + maxLat) / 2;
      this.centerLon = (minLon + maxLon) / 2;
      this.followGps = false;
      if (this.onFollowChange) this.onFollowChange(false);
      // Pick the highest zoom where the route fits comfortably inside the viewport
      const pad = 64;
      for (let z = MAX_ZOOM; z >= MIN_ZOOM; z--) {
        const dx = Math.abs(lonToWorldX(maxLon, z) - lonToWorldX(minLon, z));
        const dy = Math.abs(latToWorldY(minLat, z) - latToWorldY(maxLat, z));
        if (dx <= Math.max(120, this.viewW - pad) && dy <= Math.max(100, this.viewH - pad)) {
          this.zoom = z;
          break;
        }
      }
      this.scheduleRender();
    }

    _bindEvents() {
      this.canvas.style.touchAction = "none";
      this.canvas.style.cursor = "grab";

      this.canvas.addEventListener("pointerdown", (e) => {
        this.canvas.setPointerCapture(e.pointerId);
        this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.activePointers.size === 1) {
          this.dragging = true;
          this.lastPt = { x: e.clientX, y: e.clientY };
          this.canvas.style.cursor = "grabbing";
        } else if (this.activePointers.size === 2) {
          const pts = Array.from(this.activePointers.values());
          this.pinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        }
      });

      this.canvas.addEventListener("pointermove", (e) => {
        if (!this.activePointers.has(e.pointerId)) return;
        this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.activePointers.size === 2) {
          const pts = Array.from(this.activePointers.values());
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          if (this.pinchDist && Math.abs(d - this.pinchDist) > 36) {
            this.zoomBy(d > this.pinchDist ? 1 : -1);
            this.pinchDist = d;
          }
          return;
        }
        if (!this.dragging || !this.lastPt) return;
        const dx = e.clientX - this.lastPt.x;
        const dy = e.clientY - this.lastPt.y;
        this.lastPt = { x: e.clientX, y: e.clientY };
        const wx = lonToWorldX(this.centerLon, this.zoom) - dx;
        const wy = latToWorldY(this.centerLat, this.zoom) - dy;
        this.centerLon = worldXToLon(wx, this.zoom);
        this.centerLat = worldYToLat(wy, this.zoom);
        if (this.followGps && (Math.abs(dx) > 1 || Math.abs(dy) > 1)) {
          this.followGps = false;
          if (this.onFollowChange) this.onFollowChange(false);
        }
        this.scheduleRender();
      });

      const endPtr = (e) => {
        this.activePointers.delete(e.pointerId);
        if (this.activePointers.size < 2) this.pinchDist = null;
        if (this.activePointers.size === 0) {
          this.dragging = false;
          this.lastPt = null;
          this.canvas.style.cursor = "grab";
        }
      };
      this.canvas.addEventListener("pointerup", endPtr);
      this.canvas.addEventListener("pointercancel", endPtr);

      this.canvas.addEventListener(
        "wheel",
        (e) => {
          e.preventDefault();
          this.zoomBy(e.deltaY < 0 ? 1 : -1);
        },
        { passive: false }
      );
      window.addEventListener("resize", () => this.resize());
    }

    _getTile(z, x, y) {
      const n = Math.pow(2, z);
      const wx = ((x % n) + n) % n;
      if (y < 0 || y >= n) return null;
      const key = `${z}/${wx}/${y}`;
      if (this.tileImgs.has(key)) return this.tileImgs.get(key);

      const entry = { img: new Image(), loaded: false, failed: false };
      entry.img.crossOrigin = "anonymous";
      this.tileImgs.set(key, entry);

      // Cap memory cache cleanly at 160 tiles
      if (this.tileImgs.size > 160) {
        const oldest = this.tileImgs.keys().next().value;
        this.tileImgs.delete(oldest);
      }

      const url = `https://tile.openstreetmap.org/${z}/${wx}/${y}.png`;
      entry.img.onload = () => {
        entry.loaded = true;
        this.scheduleRender();
      };
      entry.img.onerror = () => {
        entry.failed = true;
      };

      // Try CacheStorage first (instant & offline!), then fetch live & cache
      if (this.tileCache) {
        this.tileCache
          .match(url)
          .then((hit) => {
            if (hit) return hit.blob();
            return fetch(url, { mode: "cors" }).then((resp) => {
              if (!resp.ok) throw new Error("tile");
              this.tileCache.put(url, resp.clone()).catch(() => {});
              return resp.blob();
            });
          })
          .then((blob) => {
            entry.img.src = URL.createObjectURL(blob);
          })
          .catch(() => {
            // Fall back to direct Image load (works even if CORS fetch is restricted)
            entry.img.src = url;
          });
      } else {
        entry.img.src = url;
      }
      return entry;
    }

    scheduleRender() {
      if (this.rafPending) return;
      this.rafPending = true;
      requestAnimationFrame(() => {
        this.rafPending = false;
        this.render();
      });
    }

    _toXY(lat, lon) {
      const cwx = lonToWorldX(this.centerLon, this.zoom);
      const cwy = latToWorldY(this.centerLat, this.zoom);
      return [
        this.viewW / 2 + (lonToWorldX(lon, this.zoom) - cwx),
        this.viewH / 2 + (latToWorldY(lat, this.zoom) - cwy)
      ];
    }

    render() {
      const ctx = this.ctx;
      const W = this.viewW || 680;
      const H = this.viewH || 300;
      ctx.save();
      ctx.scale(this.dpr || 1, this.dpr || 1);

      // Base background (offline fallback grid)
      ctx.fillStyle = this.darkMode ? "#0a1222" : "#e5e7eb";
      ctx.fillRect(0, 0, W, H);
      ctx.strokeStyle = this.darkMode ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.06)";
      ctx.lineWidth = 1;
      for (let x = 0; x < W; x += 34) {
        ctx.beginPath(); ctx.moveTo(x, 0); ctx.lineTo(x, H); ctx.stroke();
      }
      for (let y = 0; y < H; y += 34) {
        ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(W, y); ctx.stroke();
      }

      // Draw OpenStreetMap tiles
      let anyTile = false;
      if (this.tilesEnabled) {
        const cwx = lonToWorldX(this.centerLon, this.zoom);
        const cwy = latToWorldY(this.centerLat, this.zoom);
        const minTx = Math.floor((cwx - W / 2) / TILE_SIZE);
        const maxTx = Math.floor((cwx + W / 2) / TILE_SIZE);
        const minTy = Math.floor((cwy - H / 2) / TILE_SIZE);
        const maxTy = Math.floor((cwy + H / 2) / TILE_SIZE);

        ctx.save();
        if (this.darkMode) {
          ctx.filter = "invert(1) hue-rotate(180deg) brightness(0.84) contrast(1.06) saturate(0.55)";
        }
        for (let ty = minTy; ty <= maxTy; ty++) {
          for (let tx = minTx; tx <= maxTx; tx++) {
            const tile = this._getTile(this.zoom, tx, ty);
            if (tile && tile.loaded && !tile.failed) {
              const dx = Math.round(W / 2 + tx * TILE_SIZE - cwx);
              const dy = Math.round(H / 2 + ty * TILE_SIZE - cwy);
              ctx.drawImage(tile.img, dx, dy, TILE_SIZE, TILE_SIZE);
              anyTile = true;
            }
          }
        }
        ctx.restore();
      }

      // Accuracy halo around live GPS dot
      if (this.currentPos && isFinite(this.currentPos.lat) && isFinite(this.currentPos.lon)) {
        const [gx, gy] = this._toXY(this.currentPos.lat, this.currentPos.lon);
        const accM = Number(this.currentPos.accuracy || 0);
        if (accM > 0 && accM < 400) {
          const mPerPx =
            (156543.03392 * Math.cos((this.currentPos.lat * Math.PI) / 180)) /
            Math.pow(2, this.zoom);
          const rPx = clamp(accM / Math.max(0.05, mPerPx), 10, 110);
          ctx.fillStyle = "rgba(56, 189, 248, 0.16)";
          ctx.strokeStyle = "rgba(56, 189, 248, 0.55)";
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.arc(gx, gy, rPx, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
      }

      // Zone-colored route polyline
      if (this.route.length >= 2) {
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        // Subtle dark casing for crisp legibility over street labels
        ctx.strokeStyle = "rgba(9, 14, 26, 0.72)";
        ctx.lineWidth = 7.5;
        ctx.beginPath();
        this.route.forEach((p, idx) => {
          const [px, py] = this._toXY(p.lat, p.lon);
          if (idx === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        });
        ctx.stroke();

        ctx.lineWidth = 4.5;
        for (let i = 1; i < this.route.length; i++) {
          const a = this._toXY(this.route[i - 1].lat, this.route[i - 1].lon);
          const b = this._toXY(this.route[i].lat, this.route[i].lon);
          const z = Math.round(clamp(this.route[i].zone || 2, 1, 5));
          const col = (this.zoneMeta[z] && this.zoneMeta[z].color) || "#34d399";
          ctx.strokeStyle = col;
          ctx.beginPath();
          ctx.moveTo(a[0], a[1]);
          ctx.lineTo(b[0], b[1]);
          ctx.stroke();
        }

        // Start marker (green ring)
        const [sx, sy] = this._toXY(this.route[0].lat, this.route[0].lon);
        ctx.fillStyle = "#10b981";
        ctx.beginPath(); ctx.arc(sx, sy, 5.5, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#ecfdf5"; ctx.lineWidth = 1.8; ctx.stroke();
      }

      // Song transition pins
      for (const p of this.route) {
        if (p.song) {
          const [px, py] = this._toXY(p.lat, p.lon);
          ctx.fillStyle = "#f8fafc";
          ctx.beginPath(); ctx.arc(px, py, 5.5, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#0f172a";
          ctx.beginPath(); ctx.arc(px, py, 2.3, 0, Math.PI * 2); ctx.fill();
          ctx.font = "bold 10px system-ui";
          const lbl = String(p.song).slice(0, 18);
          const tw = ctx.measureText(lbl).width + 8;
          ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
          ctx.fillRect(px + 7, py - 11, tw, 15);
          ctx.fillStyle = "#f1f5f9";
          ctx.fillText(lbl, px + 11, py);
        }
      }

      // Current live runner dot
      const dotPos = this.currentPos || (this.route.length ? this.route[this.route.length - 1] : null);
      if (dotPos && isFinite(dotPos.lat) && isFinite(dotPos.lon)) {
        const [lx, ly] = this._toXY(dotPos.lat, dotPos.lon);
        ctx.fillStyle = "rgba(52, 211, 153, 0.30)";
        ctx.beginPath(); ctx.arc(lx, ly, 13, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = "#34d399";
        ctx.beginPath(); ctx.arc(lx, ly, 6.5, 0, Math.PI * 2); ctx.fill();
        ctx.strokeStyle = "#f8fafc"; ctx.lineWidth = 2; ctx.stroke();
      } else if (!anyTile) {
        ctx.fillStyle = "rgba(148,163,184,0.82)";
        ctx.font = "13px system-ui";
        ctx.textAlign = "center";
        ctx.fillText("Tap Locate GPS or Start Run to load OpenStreetMap", W / 2, H / 2);
        ctx.textAlign = "left";
      }

      // OpenStreetMap attribution (required by OSM tile usage policy)
      const attr = anyTile ? "© OpenStreetMap contributors" : "Offline grid · OpenStreetMap loads online";
      ctx.font = "10px system-ui";
      const aw = ctx.measureText(attr).width + 10;
      ctx.fillStyle = "rgba(9, 14, 26, 0.72)";
      ctx.fillRect(W - aw - 6, H - 19, aw, 15);
      ctx.fillStyle = "#cbd5e1";
      ctx.fillText(attr, W - aw - 1, H - 8);

      // Zoom readout badge
      ctx.fillStyle = "rgba(9, 14, 26, 0.72)";
      ctx.fillRect(6, H - 19, 44, 15);
      ctx.fillStyle = "#cbd5e1";
      ctx.fillText(`z${this.zoom}`, 12, H - 8);

      ctx.restore();
    }
  }

  global.SoundBridgeMap = OSMRouteMap;
})(window);
