/* offline.js — Service worker, livres hors ligne, progression, bandeau.
   Aucune dépendance. Les données privées ne vont jamais dans un cache partagé :
   les blobs de livres sont dans Cache API dédié 'biblio-books-v1' (par appareil),
   la progression utilisateur est synchronisée via Supabase RLS (user_id = auth.uid()). */
(function () {
  "use strict";

  const BOOKS_CACHE = "biblio-books-v1";
  const INDEX_KEY = "biblio_offline_index";      // { bookId: {title, author, cover, size, ts, kind} }
  const PROG_QUEUE_KEY = "biblio_progress_queue"; // [{userId, bookId, percent, chapter, isFinished}]
  const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;   // garde-fou 300 Mo / livre

  const B = (window.BiblioOffline = {});

  // ---------- index local des téléchargements ----------
  function loadIndex() {
    try { return JSON.parse(localStorage.getItem(INDEX_KEY)) || {}; }
    catch (e) { return {}; }
  }
  function saveIndex(idx) {
    try { localStorage.setItem(INDEX_KEY, JSON.stringify(idx)); } catch (e) {}
  }
  B.status = function (id) { return loadIndex()[id] ? "downloaded" : "none"; };
  B.list = function () { return loadIndex(); };

  async function cachePut(key, blob) {
    const c = await caches.open(BOOKS_CACHE);
    await c.put(key, new Response(blob, { headers: { "Content-Type": blob.type || "application/octet-stream" } }));
  }
  async function cacheGet(key) {
    const c = await caches.open(BOOKS_CACHE);
    return c.match(key);
  }
  async function cacheDelete(key) {
    const c = await caches.open(BOOKS_CACHE);
    await c.delete(key);
  }

  const _blobUrls = {};
  async function blobUrlFor(id, kind) {
    const res = await cacheGet(`book:${id}:${kind}`);
    if (!res) return null;
    const blob = await res.blob();
    if (_blobUrls[id]) URL.revokeObjectURL(_blobUrls[id]);
    _blobUrls[id] = URL.createObjectURL(blob);
    return _blobUrls[id];
  }

  // Résout l'URL à donner à pdf.js : pdfUrl si en ligne, sinon blob du cache.
  B.resolvePdfUrl = async function (book) {
    if (!book) return null;
    if (book.pdfData) return book.pdfUrl || null;
    try {
      if (navigator.onLine) {
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 4000);
        const r = await fetch(book.pdfUrl, { method: "HEAD", signal: ctrl.signal });
        clearTimeout(t);
        if (r.ok) return book.pdfUrl;
      }
    } catch (e) {}
    return blobUrlFor(book.id, "pdf");
  };

  // Métadonnées complètes d'un livre téléchargé (texte/images : contenu entier).
  B.getMeta = async function (id) {
    const res = await cacheGet(`book:${id}:meta`);
    if (!res) return null;
    try { return await res.json(); } catch (e) { return null; }
  };

  // ---------- Téléchargement ----------
  function ensurePersistent() {
    if (navigator.storage && navigator.storage.persist) {
      navigator.storage.persist().catch(() => {});
    }
  }

  async function storageNote(idx) {
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        return est.usage ? Math.round(est.usage / 1048576) : null;
      }
    } catch (e) {}
    return null;
  }

  function setDlState(bookId, state, pct) {
    document.querySelectorAll(`[data-offdl="${bookId}"]`).forEach((btn) => {
      btn.dataset.state = state;
      btn.classList.toggle("is-done", state === "done");
      const lbl = btn.querySelector(".off-dl-label");
      if (lbl) {
        lbl.textContent = state === "done" ? "Hors ligne" : state === "busy" ? `… ${pct || 0}%` : "";
      }
      btn.title = state === "done"
        ? "Disponible hors ligne — cliquer pour supprimer le téléchargement"
        : "Télécharger pour lire hors ligne";
    });
  }

  B.download = async function (book, onProgress) {
    if (!book || !book.id) return false;
    const idx = loadIndex();
    if (idx[book.id]) { B.remove(book.id); return true; }
    ensurePersistent();
    setDlState(book.id, "busy", 0);
    try {
      const ct = book.contentType || "text";
      if (ct === "pdf" && book.pdfUrl) {
        const res = await fetch(book.pdfUrl);
        if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
        const total = +(res.headers.get("Content-Length") || 0);
        if (total > MAX_DOWNLOAD_BYTES) throw new Error("Fichier trop volumineux");
        const reader = res.body.getReader();
        const chunks = []; let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value); got += value.length;
          const pct = total ? Math.round((got / total) * 100) : null;
          setDlState(book.id, "busy", pct);
          if (onProgress) onProgress(pct);
        }
        const blob = new Blob(chunks, { type: "application/pdf" });
        await cachePut(`book:${book.id}:pdf`, blob);
        idx[book.id] = { title: book.title, author: book.author, cover: book.cover, kind: "pdf", size: blob.size, ts: Date.now() };
        saveIndex(idx);
      } else {
        // Texte / images : on stocke l'objet livre complet (contenu déjà en mémoire ou à charger)
        const heavy = (window.ensureBookHeavyContent) ? await window.ensureBookHeavyContent(book) : book;
        const meta = { id: book.id, title: book.title, author: book.author, cover: book.cover, category: book.category, contentType: heavy.contentType, content: heavy.content, pages: heavy.pages, pdfData: heavy.pdfData };
        await cachePut(`book:${book.id}:meta`, new Blob([JSON.stringify(meta)], { type: "application/json" }));
        idx[book.id] = { title: book.title, author: book.author, cover: book.cover, kind: ct, size: JSON.stringify(meta).length, ts: Date.now() };
        saveIndex(idx);
        setDlState(book.id, "busy", 100);
      }
      setDlState(book.id, "done");
      updateBanner();
      return true;
    } catch (e) {
      console.warn("[Offline] Téléchargement impossible :", e.message);
      setDlState(book.id, "none");
      if (window.showToast) showToast("Téléchargement impossible (connexion ou espace insuffisant).");
      return false;
    }
  };

  B.remove = async function (id) {
    const idx = loadIndex();
    if (!idx[id]) return;
    await Promise.all([
      cacheDelete(`book:${id}:pdf`),
      cacheDelete(`book:${id}:meta`)
    ]);
    delete idx[id]; saveIndex(idx);
    setDlState(id, "none");
    updateBanner();
  };

  B.isReady = async function (book) {
    if (!book || !book.id) return false;
    const idx = loadIndex();
    if (!idx[book.id]) return false;
    if ((book.contentType || "text") === "pdf" && book.pdfUrl) {
      return !!(await cacheGet(`book:${book.id}:pdf`));
    }
    return !!(await cacheGet(`book:${book.id}:meta`));
  };

  // ---------- Cache auto à la lecture ----------
  B.autoCache = function (book) {
    if (!book || !book.id || loadIndex()[book.id]) return;
    if (!navigator.onLine) return;
    // PDF : on récupère le fichier complet en arrière-plan (le Range a déjà affiché la 1re page)
    if ((book.contentType || "text") === "pdf" && book.pdfUrl) {
      B.download(book).catch(() => {});
    }
  };

  // ---------- Progression : file d'attente hors ligne → Supabase ----------
  function loadQueue() {
    try { return JSON.parse(localStorage.getItem(PROG_QUEUE_KEY)) || []; }
    catch (e) { return []; }
  }
  function saveQueue(q) {
    try { localStorage.setItem(PROG_QUEUE_KEY, JSON.stringify(q.slice(-200))); } catch (e) {}
  }
  B.onProgress = function (bookId, data) {
    const user = (typeof _authUser !== "undefined") ? _authUser : null;
    if (!user || navigator.onLine) { flushProgress(); return; }
    const q = loadQueue();
    q.push({ userId: user.id, bookId, percent: data.percent, chapter: data.chapter, isFinished: !!data.isFinished, ts: Date.now() });
    saveQueue(q);
  };
  async function flushProgress() {
    const q = loadQueue();
    if (!q.length || !navigator.onLine) return;
    const user = (typeof _authUser !== "undefined") ? _authUser : null;
    if (!user) return;
    const client = (typeof getSupabaseClient === "function") ? getSupabaseClient() : null;
    if (!client) return;
    const mine = q.filter((e) => e.userId === user.id);
    if (!mine.length) { saveQueue(q.filter((e) => e.userId !== user.id)); return; }
    // Dernier état par livre
    const last = {};
    mine.forEach((e) => { last[e.bookId] = e; });
    let ok = true;
    for (const e of Object.values(last)) {
      const { error } = await client.from("reading_progress").upsert({
        user_id: user.id, book_id: e.bookId, percent: e.percent,
        chapter_idx: e.chapter || 0, is_finished: !!e.isFinished, last_read_at: new Date(e.ts || Date.now()).toISOString()
      }, { onConflict: "user_id,book_id" });
      if (error) { ok = false; break; }
    }
    if (ok) saveQueue(q.filter((e) => e.userId !== user.id));
  }
  window.addEventListener("online", flushProgress);
  setInterval(flushProgress, 60000);

  // ---------- Boutons « Télécharger » injectés sur les cartes/fiche/liseuse ----------
  function bookIdOf(el) {
    const card = el.closest("[data-id]");
    return card ? card.dataset.id : null;
  }
  function findBook(id) {
    const all = (typeof books !== "undefined" && books) ? books : [];
    return all.find((b) => b.id === id) || null;
  }
  function ensureDlButton(host) {
    if (!host || host.querySelector(".off-dl-btn")) return;
    const id = bookIdOf(host) || (host.dataset && host.dataset.bookId);
    if (!id || !findBook(id)) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "off-dl-btn";
    btn.dataset.offdl = id;
    btn.innerHTML = '<span class="off-dl-ico">⬇</span><span class="off-dl-label"></span>';
    btn.addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      const b = findBook(id);
      if (!b) return;
      if (loadIndex()[id]) B.remove(id);
      else B.download(b);
    });
    host.appendChild(btn);
    setDlState(id, loadIndex()[id] ? "done" : "none");
    host.style.position = host.style.position || "relative";
    if (getComputedStyle(host).position === "static") host.style.position = "relative";
  }
  const CARD_SEL = ".book-list-row[data-id], .book-grid-card[data-id], .personal-book-card[data-id], .profile-fav-card[data-id], .profile-read-item[data-id], .carousel-mini-card[data-id]";
  function scanCards(root) {
    (root.matches && root.matches(CARD_SEL) ? [root] : [])
      .concat([...(root.querySelectorAll ? root.querySelectorAll(CARD_SEL) : [])])
      .forEach(ensureDlButton);
  }
  function injectIntoDetailAndReader() {
    const actions = document.querySelector("#bdpActions, .bdp-actions");
    const panel = document.getElementById("bookDetailPanel");
    if (panel && !panel.hidden) {
      const idEl = document.getElementById("bdpReadBtn");
      const host = document.querySelector(".bdp-actions");
      if (host && !host.querySelector(".off-dl-btn")) {
        const id = (typeof _detailBookId !== "undefined") ? _detailBookId : null;
        if (id) {
          const b = findBook(id);
          if (b) {
            const btn = document.createElement("button");
            btn.type = "button"; btn.className = "off-dl-btn off-dl-btn-block";
            btn.dataset.offdl = id;
            btn.innerHTML = '<span class="off-dl-ico">⬇</span><span class="off-dl-label"></span>';
            btn.addEventListener("click", (e) => { e.preventDefault(); loadIndex()[id] ? B.remove(id) : B.download(b); });
            host.appendChild(btn);
            setDlState(id, loadIndex()[id] ? "done" : "none");
          }
        }
      }
    }
    const rw = document.getElementById("readerWindow");
    if (rw && !rw.hidden && !rw.querySelector(".off-dl-btn")) {
      const book = (typeof activeReadingBook !== "undefined") ? activeReadingBook : null;
      if (book && book.id) {
        const btn = document.createElement("button");
        btn.type = "button"; btn.className = "off-dl-btn off-dl-btn-reader";
        btn.dataset.offdl = book.id;
        btn.innerHTML = '<span class="off-dl-ico">⬇</span><span class="off-dl-label"></span>';
        btn.title = "Télécharger pour lire hors ligne";
        btn.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); loadIndex()[book.id] ? B.remove(book.id) : B.download(book); });
        const anchor = rw.querySelector(".reader-header-left, .reader-header, header");
        if (anchor) anchor.appendChild(btn); else rw.appendChild(btn);
        setDlState(book.id, loadIndex()[book.id] ? "done" : "none");
      }
    }
  }

  // Griser les livres non téléchargés quand hors ligne
  function markOfflineUnavailable() {
    const idx = loadIndex();
    document.querySelectorAll(CARD_SEL).forEach((el) => {
      const id = el.dataset.id;
      const ok = idx[id];
      el.classList.toggle("off-unavailable", !navigator.onLine && !ok);
      let tag = el.querySelector(".off-na-tag");
      if (!navigator.onLine && !ok && !tag) {
        tag = document.createElement("span");
        tag.className = "off-na-tag";
        tag.textContent = "Non disponible hors ligne";
        el.appendChild(tag);
      } else if ((navigator.onLine || ok) && tag) tag.remove();
    });
  }

  // ---------- Bandeau « Mode hors ligne » ----------
  let bannerEl = null;
  function buildBanner() {
    if (bannerEl) return bannerEl;
    bannerEl = document.createElement("div");
    bannerEl.id = "offlineBanner";
    bannerEl.hidden = true;
    bannerEl.innerHTML =
      '<div class="off-banner-inner">' +
      '<span class="off-banner-dot"></span>' +
      '<span class="off-banner-text">Mode hors ligne — <b class="off-banner-count">0</b> livre(s) disponible(s)</span>' +
      '<button type="button" class="off-banner-toggle" id="offBannerToggle">Détails</button>' +
      '<span class="off-banner-storage" id="offBannerStorage"></span>' +
      '</div>' +
      '<ul class="off-banner-list" id="offBannerList" hidden></ul>';
    document.body.appendChild(bannerEl);
    bannerEl.querySelector("#offBannerToggle").addEventListener("click", () => {
      const l = bannerEl.querySelector("#offBannerList");
      l.hidden = !l.hidden;
    });
    return bannerEl;
  }
  async function updateBanner() {
    const b = buildBanner();
    const offline = !navigator.onLine;
    b.hidden = !(offline || Object.keys(loadIndex()).length);
    const idx = loadIndex();
    const count = Object.keys(idx).length;
    b.querySelector(".off-banner-count").textContent = count;
    const list = b.querySelector("#offBannerList");
    list.innerHTML = Object.values(idx).map((m) =>
      `<li>📖 ${m.title}${m.author ? " — " + m.author : ""}</li>`).join("");
    try {
      if (navigator.storage && navigator.storage.estimate) {
        const est = await navigator.storage.estimate();
        if (est.usage) {
          const mb = Math.round(est.usage / 1048576);
          b.querySelector("#offBannerStorage").textContent = `· ${mb} Mo utilisés`;
        }
      }
    } catch (e) {}
  }
  window.addEventListener("online", () => { updateBanner(); markOfflineUnavailable(); });
  window.addEventListener("offline", () => { updateBanner(); markOfflineUnavailable(); });

  // ---------- Observation du DOM : boutons + état hors ligne ----------
  const mo = new MutationObserver((muts) => {
    muts.forEach((m) => m.addedNodes.forEach((n) => {
      if (n.nodeType !== 1) return;
      scanCards(n);
      if (n.id === "bookDetailPanel" || n.classList?.contains("bdp-actions")) injectIntoDetailAndReader();
      if (n.id === "readerWindow" || n.classList?.contains("reader-header")) injectIntoDetailAndReader();
    }));
    injectIntoDetailAndReader();
    markOfflineUnavailable();
  });

  // ---------- Démarrage ----------
  function init() {
    if ("serviceWorker" in navigator && location.protocol !== "file:") {
      navigator.serviceWorker.register("sw.js").catch((e) => console.warn("[SW]", e));
    }
    updateBanner();
    markOfflineUnavailable();
    scanCards(document);
    mo.observe(document.body, { childList: true, subtree: true });
    // Quand un livre est déjà ouvert et que la connexion revient, synchroniser la file
    flushProgress();
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
