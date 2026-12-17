(() => {
  "use strict";

  const SUPABASE_URL = "https://gbdqycgclxhblhhjhpbm.supabase.co";
  const SUPABASE_KEY = "sb_publishable_uFOy2HnbKAAWzDRid_ToSw_j51xMQVG";
  const EDGE_IGDB_URL = `${SUPABASE_URL}/functions/v1/coop-igdb-proxy`;

  const IGDB_FIELDS =
    "name,game_type,platforms,total_rating_count,hypes,cover.image_id,artworks.image_id,screenshots.image_id," +
    "summary,genres.name,total_rating,aggregated_rating,rating," +
    "first_release_date,websites.url," +
    "multiplayer_modes.onlinecoop,multiplayer_modes.onlinecoopmax," +
    "multiplayer_modes.onlinemax,multiplayer_modes.offlinecoopmax";

  const state = {
    games: [],
    tab: "explore",
    onlyFavorites: false,
    search: "",
    genre: "",
    sort: "title-asc",
    view: localStorage.getItem("coop_view") || "grid",
    theme: localStorage.getItem("coop_theme") || "dark",
    online: false,
    activeDetailId: null,
    parsedSyncEntries: [],
    lastRemovedId: null,
    stageItems: [],
    stageIndex: 0,
    lightboxShots: [],
    lightboxIndex: 0,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);

  function slugify(title) {
    return String(title || "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  }

  function cleanSearchTitle(title) {
    return String(title || "")
      .replace(/\b(Gold Edition|Dive Harder Edition|Restored Land|Deluxe Edition|GOTY|Complete Edition)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function titleHue(title) {
    let h = 0;
    for (let i = 0; i < title.length; i++) h = (h * 31 + title.charCodeAt(i)) % 360;
    return h;
  }

  function steamSearchUrl(title) {
    return `https://store.steampowered.com/search/?term=${encodeURIComponent(title)}`;
  }

  // Toast notifications
  let toastTimer = null;
  function showToast(msg, undoCb = null) {
    const toast = $("toast");
    const undoBtn = $("toastUndo");
    $("toastText").textContent = msg;
    if (undoCb) {
      undoBtn.hidden = false;
      undoBtn.onclick = () => {
        undoCb();
        toast.hidden = true;
      };
    } else {
      undoBtn.hidden = true;
      undoBtn.onclick = null;
    }
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 4500);
  }

  // Supabase REST helpers
  async function sbFetch(path, options = {}) {
    const headers = {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${SUPABASE_KEY}`,
      "Content-Type": "application/json",
      ...(options.headers || {}),
    };
    const res = await fetch(`${SUPABASE_URL}/rest/v1/${path}`, {
      ...options,
      headers,
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Supabase HTTP ${res.status}: ${txt}`);
    }
    if (res.status === 204 || options.headers?.Prefer?.includes("return=minimal")) {
      return null;
    }
    return res.json();
  }

  async function loadGames() {
    renderSkeletons();
    try {
      const rows = await sbFetch("coop_games?select=*&order=title.asc&limit=2000");
      state.games = rows || [];
      state.online = true;
      updateDbBadge(true);
      loadLastSync();
    } catch (err) {
      console.warn("Supabase load failed, falling back to local seed:", err);
      state.online = false;
      updateDbBadge(false);
      try {
        const res = await fetch("data/games-seed.json");
        const seed = await res.json();
        state.games = seed.map((g, idx) => ({ id: idx + 1, ...g }));
      } catch {
        state.games = [];
      }
    }
    populateGenres();
    render();
    warmCoverCache();
  }

  // Gently preloads remaining cover images into browser cache so fast scrolling has zero black flashes
  let warmerStarted = false;
  function warmCoverCache() {
    if (warmerStarted) return;
    warmerStarted = true;
    const urls = state.games.map((g) => g.cover_url).filter(Boolean);
    let idx = 0;
    const concurrency = 6;
    function next() {
      if (idx >= urls.length) return;
      const url = urls[idx++];
      const img = new Image();
      img.decoding = "async";
      img.onload = img.onerror = () => setTimeout(next, 15);
      img.src = url;
    }
    setTimeout(() => {
      for (let i = 0; i < concurrency; i++) next();
    }, 350);
  }

  async function loadLastSync() {
    try {
      const logs = await sbFetch("coop_sync_logs?select=*&order=created_at.desc&limit=1");
      if (logs && logs[0]) {
        const dt = new Date(logs[0].created_at);
        $("lastSyncLabel").textContent = `Son senkronizasyon: ${dt.toLocaleDateString("tr-TR")} ${dt.toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" })}`;
      }
    } catch {
      // ignore
    }
  }

  function updateDbBadge(ok) {
    const el = $("dbStatus");
    if (ok) {
      el.className = "db-pill";
      el.innerHTML = `<span class="db-dot"></span>Supabase Bağlı`;
    } else {
      el.className = "db-pill offline";
      el.innerHTML = `<span class="db-dot"></span>Çevrimdışı Önbellek`;
    }
  }

  async function patchGame(id, patch) {
    const idx = state.games.findIndex((g) => g.id === id);
    if (idx === -1) return;
    const prev = { ...state.games[idx] };
    state.games[idx] = { ...prev, ...patch };
    render();
    try {
      await sbFetch(`coop_games?id=eq.${id}`, {
        method: "PATCH",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify(patch),
      });
    } catch (err) {
      state.games[idx] = prev;
      render();
      showToast("Supabase güncellenemedi: " + err.message);
    }
  }

  // IGDB helper (tries local dev-server.py first, then Supabase Edge Function)
  async function igdbQuery(endpoint, query) {
    const payload = JSON.stringify({ endpoint, query });
    // Try local proxy if running on localhost/127.0.0.1
    if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
      try {
        const res = await fetch("/api/igdb", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
        });
        if (res.ok) return res.json();
      } catch {
        // fallback to Edge Function
      }
    }
    const res = await fetch(EDGE_IGDB_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        apikey: SUPABASE_KEY,
        Authorization: `Bearer ${SUPABASE_KEY}`,
      },
      body: payload,
    });
    if (!res.ok) {
      throw new Error(`IGDB proxy HTTP ${res.status}`);
    }
    return res.json();
  }

  function pickBestIgdbMatch(title, candidates) {
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const tNorm = title.toLowerCase().replace(/[^a-z0-9]/g, "");
    const tClean = cleanSearchTitle(title).toLowerCase().replace(/[^a-z0-9]/g, "");
    const score = (c) => {
      const nNorm = (c.name || "").toLowerCase().replace(/[^a-z0-9]/g, "");
      let s = 0;
      if (nNorm === tNorm) s += 250;
      else if (nNorm === tClean) s += 220;
      else if (nNorm.startsWith(tClean) && nNorm.length <= tClean.length + 5) s += 90;
      else if (nNorm.includes(tClean) || tClean.includes(nNorm)) {
        const diff = Math.abs(nNorm.length - tClean.length);
        s += Math.max(-40, 30 - diff * 3);
      } else s -= 80;
      if ((c.platforms || []).includes(6)) s += 35;
      if ((c.websites || []).some((w) => (w.url || "").includes("store.steampowered.com/app/"))) s += 45;
      if ((c.multiplayer_modes || []).some((m) => m.onlinecoop)) s += 30;
      if (c.cover?.image_id) s += 25;
      const pop = (c.total_rating_count || 0) + (c.hypes || 0);
      if (pop > 0) s += Math.min(40, Math.floor(Math.sqrt(pop)) * 4);
      if (c.first_release_date) {
        const yr = new Date(c.first_release_date * 1000).getUTCFullYear();
        if (yr >= 2020) s += 18;
        else if (yr >= 2014) s += 10;
      }
      if (c.game_type === 0) s += 20;
      else if ([1, 2, 5, 6, 7].includes(c.game_type)) s -= 30;
      return s;
    };
    const sorted = [...candidates].sort((a, b) => score(b) - score(a));
    return score(sorted[0]) >= 80 ? sorted[0] : null;
  }

  function extractIgdbFields(title, obj) {
    if (!obj) return {};
    const out = { igdb_id: obj.id || null };
    if (obj.cover?.image_id) {
      out.cover_url = `https://images.igdb.com/igdb/image/upload/t_cover_big/${obj.cover.image_id}.jpg`;
    }
    const bgId = obj.artworks?.[0]?.image_id || obj.screenshots?.[0]?.image_id;
    if (bgId) {
      out.backdrop_url = `https://images.igdb.com/igdb/image/upload/t_720p/${bgId}.jpg`;
    }
    if (obj.summary) {
      const s = obj.summary.trim();
      out.summary = s.length > 480 ? s.slice(0, 480) + "…" : s;
    }
    if (Array.isArray(obj.genres)) {
      out.genres = obj.genres.map((g) => g.name).filter(Boolean).slice(0, 4);
    }
    const rating = obj.total_rating || obj.aggregated_rating || obj.rating;
    if (rating) out.rating = Math.round(Number(rating) * 10) / 10;
    if (obj.first_release_date) {
      out.release_year = new Date(obj.first_release_date * 1000).getUTCFullYear();
    }
    const steamWeb = (obj.websites || []).find((w) => (w.url || "").includes("store.steampowered.com/app/"));
    if (steamWeb) out.steam_url = steamWeb.url;
    let maxP = 0;
    let onlineCoop = false;
    for (const mm of obj.multiplayer_modes || []) {
      if (mm.onlinecoop) onlineCoop = true;
      for (const k of ["onlinecoopmax", "onlinemax", "offlinecoopmax"]) {
        const v = Number(mm[k] || 0);
        if (v > maxP && v <= 100) maxP = v;
      }
    }
    if (maxP >= 2) out.max_players = `${maxP} kişi`;
    else if (onlineCoop) out.max_players = "Online Co-op";
    return out;
  }

  async function enrichSingleTitle(title) {
    const q = cleanSearchTitle(title).replace(/"/g, '\\"');
    // 1) Exact case-insensitive match first (prevents short names like "PEAK" matching random titles)
    const exact = await igdbQuery("games", `where name ~ "${q}"; fields ${IGDB_FIELDS}; limit 10;`);
    let best = pickBestIgdbMatch(title, exact);
    if (!best) {
      const cands = await igdbQuery("games", `search "${q}"; fields ${IGDB_FIELDS}; limit 10;`);
      best = pickBestIgdbMatch(title, cands);
    }
    return extractIgdbFields(title, best);
  }

  // Filtering & Sorting
  function populateGenres() {
    const counts = new Map();
    for (const g of state.games) {
      if (g.is_removed) continue;
      for (const gen of g.genres || []) {
        counts.set(gen, (counts.get(gen) || 0) + 1);
      }
    }
    const sorted = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    const sel = $("genreSelect");
    const cur = sel.value;
    sel.innerHTML = `<option value="">Tüm Türler (${sorted.length})</option>`;
    for (const [name, cnt] of sorted) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = `${name} (${cnt})`;
      sel.appendChild(opt);
    }
    sel.value = cur;
  }

  function getFilteredGames() {
    const q = state.search.trim().toLowerCase();
    const list = state.games.filter((g) => {
      if (state.tab === "removed") {
        if (!g.is_removed) return false;
      } else {
        if (g.is_removed) return false;
        if (state.tab === "explore" && g.status === "played") return false;
        if (state.tab === "played" && g.status !== "played") return false;
      }
      if (state.onlyFavorites && !g.is_favorite) return false;
      if (state.genre && !(g.genres || []).includes(state.genre)) return false;
      if (q) {
        const hay = `${g.title} ${(g.genres || []).join(" ")}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    list.sort((a, b) => {
      switch (state.sort) {
        case "title-desc":
          return b.title.localeCompare(a.title, "tr");
        case "rating-desc":
          return (b.rating || -1) - (a.rating || -1) || a.title.localeCompare(b.title);
        case "year-desc":
          return (b.release_year || 0) - (a.release_year || 0) || a.title.localeCompare(b.title);
        case "recent":
          return new Date(b.created_at || 0) - new Date(a.created_at || 0);
        default:
          return a.title.localeCompare(b.title, "tr");
      }
    });
    return list;
  }

  function updateCounters() {
    const active = state.games.filter((g) => !g.is_removed);
    const removed = state.games.filter((g) => g.is_removed);
    const exploreCount = active.filter((g) => g.status !== "played").length;
    const playedCount = active.filter((g) => g.status === "played").length;

    $("headerTotal").textContent = `${active.length} Oyun`;
    $("cnt-explore").textContent = exploreCount;
    $("cnt-played").textContent = playedCount;
    $("cnt-removed").textContent = removed.length;

    // Sync mobile bottom navbar badges
    $("mcnt-explore").textContent = exploreCount;
    $("mcnt-played").textContent = playedCount;
    $("mcnt-removed").textContent = removed.length;

    $("restoreAllBtn").hidden = !(state.tab === "removed" && removed.length > 0);
    $("discardedBanner").hidden = state.tab !== "removed";
  }

  function renderSkeletons() {
    const wrap = $("gamesContainer");
    wrap.className = "games-grid";
    wrap.innerHTML = Array.from({ length: 12 }, () => `<div class="skeleton"></div>`).join("");
  }

  function render() {
    updateCounters();
    const filtered = getFilteredGames();
    const activeTotal = state.games.filter((g) => !g.is_removed).length;
    $("resultSummary").textContent = `${filtered.length} oyun gösteriliyor (toplam ${activeTotal} aktif oyun)`;

    const wrap = $("gamesContainer");
    wrap.innerHTML = "";

    if (!filtered.length) {
      wrap.className = "";
      wrap.innerHTML = `
        <div class="empty-state">
          <h3>Sonuç bulunamadı</h3>
          <p>Filtreleri temizleyebilir veya yeni oyun ekleyebilirsin.</p>
        </div>
      `;
      return;
    }

    if (state.view === "list") {
      wrap.className = "games-list";
      const frag = document.createDocumentFragment();
      filtered.forEach((g, i) => frag.appendChild(createListRow(g, i)));
      wrap.appendChild(frag);
    } else {
      wrap.className = "games-grid";
      const frag = document.createDocumentFragment();
      filtered.forEach((g, i) => frag.appendChild(createGameCard(g, i)));
      wrap.appendChild(frag);
    }
  }

  function createGameCard(g, index = 99) {
    const card = document.createElement("article");
    card.className = "game-card";

    const eager = index < 24;
    const prio = index < 8 ? ' fetchpriority="high"' : "";
    const coverHtml = g.cover_url
      ? `<img class="card-cover" src="${g.cover_url}" alt="${escapeHtml(g.title)}" loading="${eager ? "eager" : "lazy"}" decoding="async"${prio}>`
      : `<div class="card-fallback" style="--hue:${titleHue(g.title)}">
           <div class="card-fallback-title">${escapeHtml(g.title)}</div>
           <div class="card-fallback-sub">Co-op Oyun</div>
         </div>`;

    const ratingBadge = g.rating ? `<span class="badge badge-rating">★ ${Math.round(g.rating)}</span>` : "";
    const newBadge = g.is_new ? `<span class="badge badge-new">YENİ</span>` : "";
    const metaLeft = g.release_year ? String(g.release_year) : "";
    const metaRight = g.max_players || "";
    const genresHtml = (g.genres || [])
      .slice(0, 2)
      .map((gen) => `<span class="genre-tag">${escapeHtml(gen)}</span>`)
      .join("");

    const steamHref = g.steam_url || steamSearchUrl(g.title);
    const ripLink = g.steamrip_url
      ? `<a class="link-chip rip" href="${escapeHtml(g.steamrip_url)}" target="_blank" rel="noopener" title="SteamRIP sayfasını aç">RIP ↗</a>`
      : "";

    const trashSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
    const removeIcon = g.is_removed ? "↺" : trashSvg;
    const removeTitle = g.is_removed ? "Ana listeye geri getir" : "Discarded listesine taşı (senkronizasyonda tekrar eklenmez)";
    const isPlayed = g.status === "played";

    card.innerHTML = `
      <div class="card-cover-wrap">
        ${coverHtml}
        <div class="card-cover-grad"></div>
        <div class="card-badges-tl">${ratingBadge}${newBadge}</div>
        <div class="card-actions-tr">
          <button class="icon-pill fav-btn ${g.is_favorite ? "fav-active" : ""}" title="Favori">${g.is_favorite ? "★" : "☆"}</button>
          <button class="icon-pill remove-btn" title="${removeTitle}">${removeIcon}</button>
        </div>
        <div class="card-bottom-overlay">
          <span>${escapeHtml(metaLeft)}</span>
          <span>${escapeHtml(metaRight)}</span>
        </div>
      </div>
      <div class="card-body">
        <h3 class="card-title" title="${escapeHtml(g.title)}">${escapeHtml(g.title)}</h3>
        ${genresHtml ? `<div class="card-genres">${genresHtml}</div>` : ""}
        <div class="card-footer">
          <button class="played-btn ${isPlayed ? "is-played" : ""}" title="${isPlayed ? "Oynandı olarak işaretli" : "Oynandı olarak işaretle"}">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            Oynandı
          </button>
          <div class="card-links">
            ${ripLink}
            <a class="link-chip" href="${escapeHtml(steamHref)}" target="_blank" rel="noopener">Steam ↗</a>
          </div>
        </div>
      </div>
    `;

    const imgEl = card.querySelector(".card-cover");
    if (imgEl) {
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        imgEl.classList.add("loaded");
      } else {
        imgEl.addEventListener("load", () => imgEl.classList.add("loaded"), { once: true });
        imgEl.addEventListener("error", () => imgEl.classList.add("loaded"), { once: true });
      }
    }

    card.querySelector(".card-cover-wrap").addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      openDetailModal(g.id);
    });
    card.querySelector(".card-title").addEventListener("click", () => openDetailModal(g.id));

    card.querySelector(".fav-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      patchGame(g.id, { is_favorite: !g.is_favorite });
    });

    card.querySelector(".remove-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      const nextRemoved = !g.is_removed;
      patchGame(g.id, { is_removed: nextRemoved });
      if (nextRemoved) {
        showToast(`"${g.title}" Discarded listesine taşındı`, () => patchGame(g.id, { is_removed: false }));
      } else {
        showToast(`"${g.title}" ana listeye geri getirildi`);
      }
    });

    card.querySelector(".played-btn").addEventListener("click", (e) => {
      e.stopPropagation();
      const nextStatus = g.status === "played" ? "backlog" : "played";
      patchGame(g.id, { status: nextStatus });
    });

    return card;
  }

  function createListRow(g) {
    const row = document.createElement("div");
    row.className = "list-row";
    const steamHref = g.steam_url || steamSearchUrl(g.title);
    const thumb = g.cover_url
      ? `<img class="list-thumb" src="${g.cover_url}" alt="" loading="lazy">`
      : `<div class="list-thumb" style="display:grid;place-items:center;font-weight:700;background:hsl(${titleHue(g.title)},40%,20%);color:#fff">${escapeHtml(g.title[0] || "?")}</div>`;

    const trashSvg = `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>`;
    const isPlayed = g.status === "played";

    row.innerHTML = `
      ${thumb}
      <div class="list-info">
        <div class="list-title">
          ${escapeHtml(g.title)}
          ${g.is_new ? `<span class="badge badge-new">YENİ</span>` : ""}
        </div>
        <div class="list-sub">
          ${g.release_year ? `<span>${g.release_year}</span>` : ""}
          ${g.rating ? `<span>★ ${Math.round(g.rating)}</span>` : ""}
          ${g.max_players ? `<span>${escapeHtml(g.max_players)}</span>` : ""}
          ${(g.genres || []).slice(0, 3).map((x) => `<span>${escapeHtml(x)}</span>`).join(" · ")}
        </div>
      </div>
      <div class="list-controls">
        <button class="played-btn ${isPlayed ? "is-played" : ""}" title="Oynandı">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
          Oynandı
        </button>
        <button class="btn btn-ghost fav-btn" style="padding:5px 9px">${g.is_favorite ? "★" : "☆"}</button>
        ${g.steamrip_url ? `<a class="link-chip rip" href="${escapeHtml(g.steamrip_url)}" target="_blank" rel="noopener">RIP ↗</a>` : ""}
        <a class="link-chip" href="${escapeHtml(steamHref)}" target="_blank" rel="noopener">Steam ↗</a>
        <button class="btn btn-danger-ghost remove-btn" style="padding:5px 9px" title="${g.is_removed ? "Geri getir" : "Discarded'a taşı"}">${g.is_removed ? "↺" : trashSvg}</button>
      </div>
    `;

    row.querySelector(".list-thumb").addEventListener("click", () => openDetailModal(g.id));
    row.querySelector(".list-title").addEventListener("click", () => openDetailModal(g.id));
    row.querySelector(".fav-btn").addEventListener("click", () => patchGame(g.id, { is_favorite: !g.is_favorite }));
    row.querySelector(".played-btn").addEventListener("click", () => {
      patchGame(g.id, { status: g.status === "played" ? "backlog" : "played" });
    });
    row.querySelector(".remove-btn").addEventListener("click", () => {
      const nextRemoved = !g.is_removed;
      patchGame(g.id, { is_removed: nextRemoved });
      if (nextRemoved) showToast(`"${g.title}" Discarded listesine taşındı`, () => patchGame(g.id, { is_removed: false }));
    });
    return row;
  }

  // Detail Modal (Steam-style unified media stage)
  function openDetailModal(id) {
    const g = state.games.find((x) => x.id === id);
    if (!g) return;
    state.activeDetailId = id;

    const poster = $("detailPoster");
    const posterCard = poster.closest(".detail-poster-card");
    if (g.cover_url) {
      poster.src = g.cover_url;
      posterCard.hidden = false;
    } else {
      posterCard.hidden = true;
    }

    $("detailTitle").textContent = g.title;
    const stats = [];
    if (g.release_year) stats.push(`📅 ${g.release_year}`);
    if (g.rating) stats.push(`★ IGDB ${Math.round(g.rating)}/100`);
    if (g.max_players) stats.push(`👥 ${g.max_players}`);
    $("detailStats").textContent = stats.join("  ·  ") || "Co-op Oyun";

    $("detailGenres").innerHTML = (g.genres || [])
      .map((gen) => `<span class="genre-tag">${escapeHtml(gen)}</span>`)
      .join("");

    $("detailSummary").textContent = g.summary || "Bu oyun için henüz IGDB açıklaması bulunamadı.";
    const playedBtn = $("detailPlayedBtn");
    const isPlayed = g.status === "played";
    playedBtn.classList.toggle("is-played", isPlayed);
    playedBtn.textContent = isPlayed ? "✓ Oynandı" : "✓ Oynandı İşaretle";
    $("detailFavBtn").textContent = g.is_favorite ? "★ Favorilerde" : "☆ Favori";
    $("detailSteamLink").href = g.steam_url || steamSearchUrl(g.title);

    const ripBtn = $("detailSteamripLink");
    if (g.steamrip_url) {
      ripBtn.href = g.steamrip_url;
      ripBtn.hidden = false;
    } else {
      ripBtn.hidden = true;
    }

    const discardBtn = $("detailDiscardBtn");
    discardBtn.textContent = g.is_removed ? "↺ Geri Getir" : "🗑 Discarded";

    $("detailModal").hidden = false;
    loadDetailMedia(g);
  }

  async function loadDetailMedia(g, forceRefresh = false) {
    const loadingEl = $("detailMediaLoading");
    const stageEl = $("detailStage");
    const stripEl = $("detailThumbStrip");

    // Show immediate placeholder backdrop while loading
    const fallbackImg = g.backdrop_url || g.cover_url;
    stageEl.innerHTML = fallbackImg
      ? `<img src="${escapeHtml(fallbackImg)}" alt="${escapeHtml(g.title)}">`
      : `<div style="color:var(--text-dim);font-size:13px">Medya bulunamadı</div>`;
    stripEl.hidden = true;
    $("stagePrev").hidden = true;
    $("stageNext").hidden = true;
    $("stageZoom").hidden = true;

    const cachedShots = Array.isArray(g.screenshots) ? g.screenshots : [];
    const cachedVids = Array.isArray(g.videos) ? g.videos : [];

    if (!forceRefresh && (cachedShots.length > 0 || cachedVids.length > 0)) {
      renderDetailStage(g, cachedShots, cachedVids);
      return;
    }

    loadingEl.hidden = false;
    try {
      const mediaFields = "name,screenshots.image_id,artworks.image_id,videos.video_id,videos.name";
      let obj = null;
      if (g.igdb_id) {
        const res = await igdbQuery("games", `where id = ${g.igdb_id}; fields ${mediaFields}; limit 1;`);
        obj = Array.isArray(res) ? res[0] : null;
      } else {
        const q = cleanSearchTitle(g.title).replace(/"/g, '\\"');
        const res = await igdbQuery("games", `search "${q}"; fields ${mediaFields}; limit 5;`);
        obj = pickBestIgdbMatch(g.title, res);
      }

      if (state.activeDetailId !== g.id) return;

      const shots = [];
      const seenShot = new Set();
      for (const s of [...(obj?.screenshots || []), ...(obj?.artworks || [])]) {
        if (!s?.image_id || seenShot.has(s.image_id)) continue;
        seenShot.add(s.image_id);
        shots.push({
          thumb: `https://images.igdb.com/igdb/image/upload/t_screenshot_med/${s.image_id}.jpg`,
          full: `https://images.igdb.com/igdb/image/upload/t_1080p/${s.image_id}.jpg`,
        });
      }

      const vids = [];
      const seenVid = new Set();
      for (const v of obj?.videos || []) {
        if (!v?.video_id || seenVid.has(v.video_id)) continue;
        seenVid.add(v.video_id);
        vids.push({
          video_id: v.video_id,
          name: v.name || "Fragman",
        });
      }

      renderDetailStage(g, shots, vids);

      if (shots.length || vids.length) {
        const idx = state.games.findIndex((x) => x.id === g.id);
        if (idx !== -1) {
          state.games[idx].screenshots = shots;
          state.games[idx].videos = vids;
        }
        sbFetch(`coop_games?id=eq.${g.id}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ screenshots: shots, videos: vids }),
        }).catch(() => {});
      }
    } catch (err) {
      console.warn("Media fetch failed:", err);
    } finally {
      if (state.activeDetailId === g.id) {
        loadingEl.hidden = true;
      }
    }
  }

  function renderDetailStage(g, shots, vids) {
    const items = [
      ...vids.map((v) => ({
        type: "video",
        video_id: v.video_id,
        name: v.name,
        thumb: `https://img.youtube.com/vi/${v.video_id}/hqdefault.jpg`,
      })),
      ...shots.map((s) => ({
        type: "image",
        thumb: s.thumb,
        full: s.full,
      })),
    ];

    state.stageItems = items;
    state.stageIndex = 0;

    const strip = $("detailThumbStrip");
    strip.innerHTML = "";

    if (!items.length) {
      strip.hidden = true;
      $("stagePrev").hidden = true;
      $("stageNext").hidden = true;
      $("stageZoom").hidden = true;
      return;
    }

    strip.hidden = items.length <= 1;
    $("stagePrev").hidden = items.length <= 1;
    $("stageNext").hidden = items.length <= 1;

    items.forEach((item, idx) => {
      const card = document.createElement("div");
      card.className = "media-thumb-card";
      card.innerHTML = `
        <img src="${escapeHtml(item.thumb)}" alt="" loading="lazy">
        ${item.type === "video" ? `<span class="thumb-vid-badge">▶ Video</span>` : ""}
      `;
      card.addEventListener("click", () => selectStageItem(idx, false));
      strip.appendChild(card);
    });

    selectStageItem(0, false);
  }

  function selectStageItem(index, autoplayVideo = false) {
    const items = state.stageItems;
    if (!items.length) return;
    const i = ((index % items.length) + items.length) % items.length;
    state.stageIndex = i;
    const item = items[i];
    const stageEl = $("detailStage");

    const thumbs = $("detailThumbStrip").querySelectorAll(".media-thumb-card");
    thumbs.forEach((el, idx) => {
      el.classList.toggle("active", idx === i);
      if (idx === i) el.scrollIntoView({ behavior: "smooth", inline: "nearest", block: "nearest" });
    });

    if (item.type === "video") {
      $("stageZoom").hidden = true;
      if (autoplayVideo) {
        stageEl.innerHTML = `<iframe src="https://www.youtube.com/embed/${encodeURIComponent(item.video_id)}?autoplay=1&rel=0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe>`;
      } else {
        stageEl.innerHTML = `
          <div class="stage-video-poster">
            <img src="https://img.youtube.com/vi/${escapeHtml(item.video_id)}/hqdefault.jpg" alt="${escapeHtml(item.name)}">
            <div class="stage-play-btn">▶</div>
            <div class="stage-video-caption">🎬 ${escapeHtml(item.name)}</div>
          </div>
        `;
        stageEl.querySelector(".stage-video-poster").addEventListener("click", () => selectStageItem(i, true));
      }
    } else {
      $("stageZoom").hidden = false;
      stageEl.innerHTML = `<img src="${escapeHtml(item.full)}" alt="Ekran görüntüsü">`;
      stageEl.querySelector("img").addEventListener("click", () => openLightboxFromStage(item.full));
    }
  }

  function openLightboxFromStage(fullUrl) {
    const imgItems = state.stageItems.filter((x) => x.type === "image");
    const idx = Math.max(0, imgItems.findIndex((x) => x.full === fullUrl));
    openLightbox(imgItems, idx);
  }

  function openLightbox(shots, index) {
    state.lightboxShots = shots;
    state.lightboxIndex = index;
    updateLightbox();
    $("lightboxModal").hidden = false;
  }

  function updateLightbox() {
    const shots = state.lightboxShots;
    if (!shots.length) return;
    const i = ((state.lightboxIndex % shots.length) + shots.length) % shots.length;
    state.lightboxIndex = i;
    $("lbImg").src = shots[i].full;
    $("lbCounter").textContent = `${i + 1} / ${shots.length}`;
    $("lbPrev").hidden = shots.length <= 1;
    $("lbNext").hidden = shots.length <= 1;
  }

  // SteamRIP Parser (accepts Bookmarklet JSON OR raw SteamRIP HTML)
  function parseSteamripInput(raw) {
    const text = (raw || "").trim();
    if (!text) return [];

    // 1) Try JSON from Bookmarklet
    if (text.startsWith("[") || text.startsWith("{")) {
      try {
        const data = JSON.parse(text);
        const arr = Array.isArray(data) ? data : data.entries || [];
        return arr
          .filter((x) => x && x.title)
          .map((x) => ({
            title: String(x.title).trim(),
            steamrip_url: x.steamrip_url || x.url || null,
          }));
      } catch {
        // fall through to HTML parser
      }
    }

    // 2) Parse HTML links containing + Co-op
    const doc = new DOMParser().parseFromString(text, "text/html");
    const links = doc.querySelectorAll("a[href]");
    const seen = new Set();
    const out = [];
    for (const a of links) {
      const label = (a.textContent || "").trim();
      if (!/\+\s*co-?op/i.test(label)) continue;
      let href = a.getAttribute("href") || "";
      if (href.startsWith("/")) href = "https://steamrip.com" + href;
      const cleaned = label
        .replace(/\s*\([^)]*co-?op[^)]*\)/gi, "")
        .replace(/\s*\+\s*(co-?op|online|multiplayer|all dlc[s]?|dlc[s]?).*$/gi, "")
        .replace(/\s*free\s*download.*$/gi, "")
        .replace(/\s+/g, " ")
        .replace(/[\s\-–—|:]+$/g, "")
        .trim();
      if (!cleaned) continue;
      const slug = slugify(cleaned);
      if (seen.has(slug)) continue;
      seen.add(slug);
      out.push({ title: cleaned, steamrip_url: href || null });
    }
    return out;
  }

  function previewParsedSync(raw) {
    const entries = parseSteamripInput(raw);
    state.parsedSyncEntries = entries;
    const btn = $("syncRunImportBtn");
    const prev = $("syncPreviewText");

    if (!entries.length) {
      prev.textContent = raw.trim() ? "'+Co-op' içeren geçerli giriş bulunamadı." : "";
      btn.disabled = true;
      return;
    }

    const existingBySlug = new Map(state.games.map((g) => [g.slug, g]));
    let newCount = 0;
    let linkUpdates = 0;
    let skippedDiscarded = 0;
    for (const e of entries) {
      const slug = slugify(e.title);
      const ex = existingBySlug.get(slug);
      if (!ex) {
        newCount++;
      } else if (ex.is_removed) {
        skippedDiscarded++;
      } else if (e.steamrip_url && !ex.steamrip_url) {
        linkUpdates++;
      }
    }

    const parts = [`${newCount} yeni oyun eklenecek`];
    if (linkUpdates > 0) parts.push(`${linkUpdates} SteamRIP linki güncellenecek`);
    if (skippedDiscarded > 0) parts.push(`${skippedDiscarded} Discarded oyun atlandı`);
    prev.textContent = `${entries.length} +Co-op oyun algılandı → ${parts.join(", ")}.`;
    btn.disabled = newCount === 0 && linkUpdates === 0;
  }

  async function runSyncImport(entries, source = "html-paste") {
    const btn = $("syncRunImportBtn");
    const prev = $("syncPreviewText");
    btn.disabled = true;

    const existingBySlug = new Map(state.games.map((g) => [g.slug, g]));
    const toInsert = [];
    const toUpdateLinks = [];

    for (const e of entries) {
      const slug = slugify(e.title);
      if (!slug) continue;
      const ex = existingBySlug.get(slug);
      if (!ex) {
        toInsert.push({
          slug,
          title: e.title,
          steamrip_url: e.steamrip_url || null,
          steam_url: steamSearchUrl(e.title),
          genres: [],
          status: "backlog",
          is_favorite: false,
          is_removed: false,
          is_new: true,
          notes: "",
        });
      } else if (!ex.is_removed && e.steamrip_url && ex.steamrip_url !== e.steamrip_url) {
        toUpdateLinks.push({ id: ex.id, steamrip_url: e.steamrip_url });
      }
    }

    // Enrich new games via IGDB
    for (let i = 0; i < toInsert.length; i++) {
      prev.textContent = `IGDB görselleri çekiliyor (${i + 1}/${toInsert.length}): ${toInsert[i].title}...`;
      try {
        const meta = await enrichSingleTitle(toInsert[i].title);
        Object.assign(toInsert[i], meta);
      } catch (err) {
        console.warn("IGDB enrich skipped for", toInsert[i].title, err);
      }
      await new Promise((r) => setTimeout(r, 260));
    }

    // Insert new games into Supabase
    if (toInsert.length) {
      prev.textContent = `Supabase'e ${toInsert.length} yeni oyun kaydediliyor...`;
      await sbFetch("coop_games?on_conflict=slug", {
        method: "POST",
        headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify(toInsert),
      });
    }

    // Update SteamRIP URLs for existing games
    if (toUpdateLinks.length) {
      prev.textContent = `${toUpdateLinks.length} mevcut oyunun SteamRIP linki güncelleniyor...`;
      for (const u of toUpdateLinks) {
        await sbFetch(`coop_games?id=eq.${u.id}`, {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ steamrip_url: u.steamrip_url }),
        });
      }
    }

    // Write sync log
    try {
      await sbFetch("coop_sync_logs", {
        method: "POST",
        headers: { Prefer: "return=minimal" },
        body: JSON.stringify({
          source,
          total_found: entries.length,
          added_count: toInsert.length,
          updated_count: toUpdateLinks.length,
        }),
      });
    } catch {
      // ignore
    }

    await loadGames();
    $("syncModal").hidden = true;
    $("syncPasteArea").value = "";
    showToast(`Senkronizasyon tamamlandı: +${toInsert.length} yeni oyun, ${toUpdateLinks.length} link güncellendi!`);
  }

  function buildBookmarkletCode() {
    const fn = () => {
      const seen = new Set();
      const out = [];
      document.querySelectorAll("a[href]").forEach((a) => {
        const t = (a.textContent || "").trim();
        if (!/\+\s*co-?op/i.test(t)) return;
        const title = t
          .replace(/\s*\([^)]*co-?op[^)]*\)/gi, "")
          .replace(/\s*\+\s*(co-?op|online|multiplayer|all dlc[s]?|dlc[s]?).*$/gi, "")
          .replace(/\s*free\s*download.*$/gi, "")
          .replace(/\s+/g, " ")
          .replace(/[\s\-–—|:]+$/g, "")
          .trim();
        if (!title) return;
        const k = title.toLowerCase();
        if (seen.has(k)) return;
        seen.add(k);
        out.push({ title, steamrip_url: a.href });
      });
      const json = JSON.stringify(out);
      navigator.clipboard
        .writeText(json)
        .then(() => alert(out.length + " adet +Co-op oyun linkleriyle panoya kopyalandı! Şimdi Co-op Vault'a yapıştır."))
        .catch(() => prompt(out.length + " oyun bulundu, kopyala:", json));
    };
    return `javascript:(${fn.toString()})()`;
  }

  async function openSyncModal() {
    $("syncModal").hidden = false;
    const statusEl = $("syncLiveStatus");
    statusEl.className = "sync-status";
    statusEl.textContent = "SteamRIP bağlantısı deneniyor...";

    if (location.hostname === "127.0.0.1" || location.hostname === "localhost") {
      try {
        const res = await fetch("/api/sync-steamrip", { method: "POST" });
        const data = await res.json();
        if (!data.blocked && Array.isArray(data.entries) && data.entries.length > 0) {
          statusEl.className = "sync-status ok";
          statusEl.textContent = `✓ SteamRIP'ten canlı olarak ${data.entries.length} adet +Co-op oyun çekildi! Aşağıdaki butondan Supabase'e aktarabilirsin.`;
          $("syncPasteArea").value = JSON.stringify(data.entries);
          previewParsedSync($("syncPasteArea").value);
          return;
        }
      } catch {
        // fall through
      }
    }

    statusEl.className = "sync-status warn";
    statusEl.innerHTML =
      `<strong>Cloudflare koruması aktif:</strong> SteamRIP otomatik sunucu isteklerini engelliyor. ` +
      `Aşağıdaki <strong>Tek Tık Bookmarklet</strong> ile tarayıcından 2 saniyede tüm <code>+Co-op</code> oyunları linkleriyle çekebilirsin.`;
  }

  // Export helpers
  function downloadFile(filename, content, mime) {
    const blob = new Blob([content], { type: mime });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function escapeHtml(str) {
    return String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  // Theme & View initialization
  function applyTheme() {
    document.documentElement.setAttribute("data-theme", state.theme);
    $("themeBtn").textContent = state.theme === "dark" ? "☀" : "☾";
    localStorage.setItem("coop_theme", state.theme);
  }

  function applyViewToggle() {
    $("viewGridBtn").classList.toggle("active", state.view === "grid");
    $("viewListBtn").classList.toggle("active", state.view === "list");
    localStorage.setItem("coop_view", state.view);
  }

  // Bind UI events
  function bindEvents() {
    // Bookmarklet setup
    const bmCode = buildBookmarkletCode();
    $("bookmarkletAnchor").href = bmCode;
    $("copyBookmarkletBtn").addEventListener("click", async () => {
      await navigator.clipboard.writeText(bmCode);
      showToast("Bookmarklet kodu kopyalandı!");
    });

    // Tabs (desktop top row + mobile bottom navbar synced)
    const setActiveTab = (tab, scrollTop = false) => {
      state.tab = tab;
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      document.querySelectorAll(".mnav-btn").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
      render();
      if (scrollTop) window.scrollTo({ top: 0, behavior: "smooth" });
    };

    $("statusTabs").addEventListener("click", (e) => {
      const btn = e.target.closest(".tab-btn");
      if (!btn) return;
      setActiveTab(btn.dataset.tab, false);
    });

    $("mobileNav").addEventListener("click", (e) => {
      const btn = e.target.closest(".mnav-btn");
      if (!btn) return;
      setActiveTab(btn.dataset.tab, true);
    });

    // Search & Filters
    $("searchInput").addEventListener("input", (e) => {
      state.search = e.target.value;
      render();
    });
    $("genreSelect").addEventListener("change", (e) => {
      state.genre = e.target.value;
      render();
    });
    $("favFilterBtn").addEventListener("click", () => {
      state.onlyFavorites = !state.onlyFavorites;
      $("favFilterBtn").classList.toggle("fav-filter-active", state.onlyFavorites);
      render();
    });
    $("sortSelect").addEventListener("change", (e) => {
      state.sort = e.target.value;
      render();
    });

    // View toggle
    $("viewGridBtn").addEventListener("click", () => {
      state.view = "grid";
      applyViewToggle();
      render();
    });
    $("viewListBtn").addEventListener("click", () => {
      state.view = "list";
      applyViewToggle();
      render();
    });

    // Theme
    $("themeBtn").addEventListener("click", () => {
      state.theme = state.theme === "dark" ? "paper" : "dark";
      applyTheme();
    });

    // Random picker
    $("randomBtn").addEventListener("click", () => {
      const pool = getFilteredGames();
      if (!pool.length) {
        showToast("Seçilecek oyun yok!");
        return;
      }
      const pick = pool[Math.floor(Math.random() * pool.length)];
      openDetailModal(pick.id);
      showToast(`🎲 Bu geceki co-op seçimi: ${pick.title}`);
    });

    // Restore all removed
    $("restoreAllBtn").addEventListener("click", async () => {
      const removed = state.games.filter((g) => g.is_removed);
      if (!removed.length) return;
      if (!confirm(`Kaldırılan ${removed.length} oyunun hepsi geri getirilsin mi?`)) return;
      for (const g of removed) g.is_removed = false;
      render();
      try {
        await sbFetch("coop_games?is_removed=eq.true", {
          method: "PATCH",
          headers: { Prefer: "return=minimal" },
          body: JSON.stringify({ is_removed: false }),
        });
        showToast(`${removed.length} oyun geri getirildi!`);
      } catch (err) {
        showToast("Geri getirme hatası: " + err.message);
      }
    });

    // Detail modal events
    const closeDetail = () => {
      $("detailModal").hidden = true;
      $("detailStage").innerHTML = "";
    };
    $("detailClose").addEventListener("click", closeDetail);
    $("detailModal").addEventListener("click", (e) => {
      if (e.target === $("detailModal")) closeDetail();
    });
    $("stagePrev").addEventListener("click", () => selectStageItem(state.stageIndex - 1, false));
    $("stageNext").addEventListener("click", () => selectStageItem(state.stageIndex + 1, false));
    $("stageZoom").addEventListener("click", () => {
      const cur = state.stageItems[state.stageIndex];
      if (cur && cur.type === "image") openLightboxFromStage(cur.full);
    });
    $("lbClose").addEventListener("click", () => ($("lightboxModal").hidden = true));
    $("lightboxModal").addEventListener("click", (e) => {
      if (e.target === $("lightboxModal")) $("lightboxModal").hidden = true;
    });
    $("lbPrev").addEventListener("click", () => {
      state.lightboxIndex--;
      updateLightbox();
    });
    $("lbNext").addEventListener("click", () => {
      state.lightboxIndex++;
      updateLightbox();
    });
    $("detailPlayedBtn").addEventListener("click", () => {
      const g = state.games.find((x) => x.id === state.activeDetailId);
      if (!g) return;
      const nextPlayed = g.status !== "played";
      patchGame(g.id, { status: nextPlayed ? "played" : "backlog" });
      $("detailPlayedBtn").classList.toggle("is-played", nextPlayed);
      $("detailPlayedBtn").textContent = nextPlayed ? "✓ Oynandı" : "✓ Oynandı İşaretle";
    });
    $("detailFavBtn").addEventListener("click", () => {
      const g = state.games.find((x) => x.id === state.activeDetailId);
      if (!g) return;
      const next = !g.is_favorite;
      patchGame(g.id, { is_favorite: next });
      $("detailFavBtn").textContent = next ? "★ Favorilerde" : "☆ Favoriye Ekle";
    });
    $("detailDiscardBtn").addEventListener("click", async () => {
      const g = state.games.find((x) => x.id === state.activeDetailId);
      if (!g) return;
      const nextRemoved = !g.is_removed;
      await patchGame(g.id, { is_removed: nextRemoved });
      $("detailModal").hidden = true;
      if (nextRemoved) {
        showToast(`"${g.title}" Discarded listesine taşındı`, () => patchGame(g.id, { is_removed: false }));
      } else {
        showToast(`"${g.title}" ana listeye geri getirildi`);
      }
    });
    $("detailRefreshIgdb").addEventListener("click", async () => {
      const g = state.games.find((x) => x.id === state.activeDetailId);
      if (!g) return;
      const btn = $("detailRefreshIgdb");
      btn.disabled = true;
      btn.textContent = "Çekiliyor...";
      try {
        const meta = await enrichSingleTitle(g.title);
        if (Object.keys(meta).length) {
          await patchGame(g.id, meta);
          populateGenres();
          openDetailModal(g.id);
          loadDetailMedia(state.games.find((x) => x.id === g.id), true);
          showToast("IGDB bilgileri güncellendi!");
        } else {
          showToast("IGDB'de eşleşme bulunamadı.");
        }
      } catch (err) {
        showToast("IGDB hatası: " + err.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "↻ IGDB Yenile";
      }
    });

    // Sync modal events
    $("syncBtn").addEventListener("click", openSyncModal);
    $("syncClose").addEventListener("click", () => ($("syncModal").hidden = true));
    $("syncModal").addEventListener("click", (e) => {
      if (e.target === $("syncModal")) $("syncModal").hidden = true;
    });
    $("syncPasteArea").addEventListener("input", (e) => previewParsedSync(e.target.value));
    $("syncRunImportBtn").addEventListener("click", () => {
      if (state.parsedSyncEntries.length) {
        runSyncImport(state.parsedSyncEntries, "bookmarklet-or-html");
      }
    });

    const dz = $("syncDropzone");
    const fileIn = $("syncFileInput");
    dz.addEventListener("click", () => fileIn.click());
    dz.addEventListener("dragover", (e) => {
      e.preventDefault();
      dz.classList.add("dragover");
    });
    dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
    dz.addEventListener("drop", (e) => {
      e.preventDefault();
      dz.classList.remove("dragover");
      const file = e.dataTransfer.files?.[0];
      if (file) readDroppedFile(file);
    });
    fileIn.addEventListener("change", (e) => {
      const file = e.target.files?.[0];
      if (file) readDroppedFile(file);
    });

    function readDroppedFile(file) {
      const reader = new FileReader();
      reader.onload = () => {
        $("syncPasteArea").value = String(reader.result || "");
        previewParsedSync($("syncPasteArea").value);
      };
      reader.readAsText(file);
    }

    // Add manual game modal
    $("addGameBtn").addEventListener("click", () => {
      $("addTitleInput").value = "";
      $("addSteamripInput").value = "";
      $("addStatusMsg").textContent = "";
      $("addModal").hidden = false;
      $("addTitleInput").focus();
    });
    const closeAdd = () => ($("addModal").hidden = true);
    $("addClose").addEventListener("click", closeAdd);
    $("addCancelBtn").addEventListener("click", closeAdd);
    $("addModal").addEventListener("click", (e) => {
      if (e.target === $("addModal")) closeAdd();
    });
    $("addConfirmBtn").addEventListener("click", async () => {
      const title = $("addTitleInput").value.trim();
      const ripUrl = $("addSteamripInput").value.trim() || null;
      if (!title) return;
      const btn = $("addConfirmBtn");
      const msg = $("addStatusMsg");
      btn.disabled = true;
      msg.textContent = "IGDB'den görsel ve bilgiler çekiliyor...";
      try {
        const meta = await enrichSingleTitle(title).catch(() => ({}));
        const row = {
          slug: slugify(title),
          title,
          steamrip_url: ripUrl,
          steam_url: steamSearchUrl(title),
          genres: [],
          status: "backlog",
          is_favorite: false,
          is_removed: false,
          is_new: true,
          notes: "",
          ...meta,
        };
        await sbFetch("coop_games?on_conflict=slug", {
          method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify([row]),
        });
        await loadGames();
        closeAdd();
        showToast(`"${title}" eklendi!`);
      } catch (err) {
        msg.textContent = "Hata: " + err.message;
      } finally {
        btn.disabled = false;
      }
    });

    // Export modal
    $("exportBtn").addEventListener("click", () => ($("exportModal").hidden = false));
    $("exportClose").addEventListener("click", () => ($("exportModal").hidden = true));
    $("exportModal").addEventListener("click", (e) => {
      if (e.target === $("exportModal")) $("exportModal").hidden = true;
    });
    $("dlCsvBtn").addEventListener("click", () => {
      const active = state.games.filter((g) => !g.is_removed);
      const csv =
        "\ufeff#,Oyun,Durum,Puan,Yıl,Türler,Steam,SteamRIP\n" +
        active
          .map(
            (g, i) =>
              `${i + 1},"${g.title.replace(/"/g, '""')}",${g.status},${g.rating || ""},${g.release_year || ""},"${(g.genres || []).join(", ")}",${g.steam_url || ""},${g.steamrip_url || ""}`
          )
          .join("\n");
      downloadFile("coop-oyunlar.csv", csv, "text/csv;charset=utf-8");
    });
    $("dlMdBtn").addEventListener("click", () => {
      const active = state.games.filter((g) => !g.is_removed);
      const md =
        "# Co-op Oyunlar\n\n" +
        active
          .map((g, i) => `${i + 1}. [${g.title}](${g.steam_url || steamSearchUrl(g.title)})${g.steamrip_url ? ` · [SteamRIP](${g.steamrip_url})` : ""}`)
          .join("\n");
      downloadFile("coop-oyunlar.md", md, "text/markdown;charset=utf-8");
    });
    $("dlJsonBtn").addEventListener("click", () => {
      const active = state.games.filter((g) => !g.is_removed);
      downloadFile("coop-oyunlar.json", JSON.stringify(active, null, 2), "application/json");
    });

    // Escape & Lightbox keyboard navigation
    document.addEventListener("keydown", (e) => {
      if (!$("lightboxModal").hidden) {
        if (e.key === "Escape") $("lightboxModal").hidden = true;
        else if (e.key === "ArrowLeft") { state.lightboxIndex--; updateLightbox(); }
        else if (e.key === "ArrowRight") { state.lightboxIndex++; updateLightbox(); }
        return;
      }
      if (e.key === "Escape") {
        $("detailModal").hidden = true;
        $("detailStage").innerHTML = "";
        $("syncModal").hidden = true;
        $("addModal").hidden = true;
        $("exportModal").hidden = true;
      }
    });
  }

  applyTheme();
  applyViewToggle();
  bindEvents();
  loadGames();
})();
