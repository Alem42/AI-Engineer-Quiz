/* Keepstack single-page client. Vanilla JS, no build step. */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const state = { token: localStorage.getItem("keepstack_token"), user: null };

// ---------- API helper ----------
async function api(path, opts = {}) {
  const headers = opts.headers || {};
  if (state.token) headers["Authorization"] = "Bearer " + state.token;
  if (opts.json) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
  const method = opts.method ?? (opts.json ? "POST" : "GET");
  const res = await fetch(path, { ...opts, method, headers });
  if (res.status === 401) { logout(); throw new Error("unauthorised"); }
  if (!res.ok) { const t = await res.text(); throw new Error(t || res.statusText); }
  return res.headers.get("content-type")?.includes("json") ? res.json() : res;
}

let toastTimer;
function toast(msg, kind = "ok") {
  clearTimeout(toastTimer);
  const t = $("#toast"); t.textContent = msg; t.className = "toast " + kind;
  toastTimer = setTimeout(() => t.classList.add("hidden"), 3200);
}
const fmtBytes = (b) => { if (!b) return "0 B"; const u = ["B","KB","MB","GB","TB"]; const i = Math.floor(Math.log(b)/Math.log(1024)); return (b/Math.pow(1024,i)).toFixed(i?1:0)+" "+u[i]; };
const esc = (s) => (s ?? "").toString().replace(/[&<>"]/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));

// ---------- auth ----------
$("#login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const r = await api("/api/auth/login", { json: { username: $("#login-user").value, password: $("#login-pass").value } });
    state.token = r.token; localStorage.setItem("keepstack_token", r.token);
    state.user = r.user; enterApp();
  } catch { $("#login-error").textContent = "Invalid credentials"; $("#login-error").classList.remove("hidden"); }
});
$("#btn-logout").addEventListener("click", logout);
function logout() {
  clearTimeout(searchTimer);
  libraryRequest?.abort();
  optionsRequest?.abort();
  localStorage.removeItem("keepstack_token"); state.token = null; state.user = null;
  $("#app").classList.add("hidden"); $("#login").classList.remove("hidden");
}

function enterApp() {
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  $("#user-label").textContent = `${state.user.username} (${state.user.role})`;
  const isAdmin = state.user.role === "admin";
  $$(".admin-only").forEach(el => el.classList.toggle("hidden", !isAdmin));
  $('.nav-item[data-view="library"]').click();
}

// ---------- navigation ----------
$$(".nav-item").forEach(btn => btn.addEventListener("click", () => {
  $$(".nav-item").forEach(b => b.classList.remove("active")); btn.classList.add("active");
  const view = btn.dataset.view;
  $$(".view").forEach(v => v.classList.add("hidden"));
  $("#view-" + (view === "library" ? "library" : view)).classList.remove("hidden");
  $("#facets").classList.toggle("hidden", view !== "library");
  if (view === "library") { loadFilterOptions(); loadLibrary(); }
  if (view === "collections") loadCollections();
  if (view === "dashboard") loadDashboard();
  if (view === "users") loadUsers();
  if (view === "audit") loadAudit();
}));

// ---------- library / search ----------
const PAGE_SIZE = 12;
const tags = { include: new Set(), exclude: new Set() };
let searchTimer, libraryRequest, optionsRequest;
let currentPage = 1, resultsReady = false, exporting = false;

function filterParams() {
  const params = new URLSearchParams({ sort: $("#sort").value });
  const keyword = $("#search").value.trim();
  if (keyword) params.set("q", keyword);
  if ($("#collection-filter").value) params.set("collection_id", $("#collection-filter").value);
  if ($("#media-filter").value) params.set("media_type", $("#media-filter").value);
  for (const [kind, names] of Object.entries(tags)) {
    for (const name of names) params.append(kind + "_tag", name);
  }
  return params;
}

function setCollectionOptions(collections) {
  const select = $("#collection-filter");
  const value = select.value;
  const selected = select.selectedOptions[0];
  select.replaceChildren(new Option("All collections", ""),
    ...collections.map(c => new Option(c.name, c.id)));
  if (value && !collections.some(c => String(c.id) === value)) select.add(selected);
  select.value = value;
}

async function loadFilterOptions() {
  optionsRequest?.abort();
  optionsRequest = new AbortController();
  const { signal } = optionsRequest;
  $("#options-error").classList.add("hidden");
  try {
    const [collections, tagList] = await Promise.all([
      api("/api/collections", { signal }), api("/api/tags", { signal }),
    ]);
    if (signal.aborted) return;
    setCollectionOptions(collections.collections);
    $("#tag-options").replaceChildren(...tagList.tags.map(t => new Option(t.name, t.name)));
  } catch {
    if (!signal.aborted) $("#options-error").classList.remove("hidden");
  }
}

function renderActiveFilters() {
  const chips = $("#filter-chips");
  chips.replaceChildren();
  for (const [kind, names] of Object.entries(tags)) {
    for (const name of names) {
      const chip = document.createElement("button");
      chip.className = "chip " + kind;
      chip.textContent = (kind === "include" ? "Include · " : "Exclude · ") + name;
      chip.setAttribute("aria-label", "Remove filter " + chip.textContent);
      chip.onclick = () => { names.delete(name); loadLibrary(); };
      chips.append(chip);
    }
  }
  const active = chips.childElementCount || $("#search").value ||
    $("#collection-filter").value || $("#media-filter").value;
  $("#active-filters").classList.toggle("hidden", !active);
}

for (const [kind, names] of Object.entries(tags)) {
  $("#" + kind + "-form").onsubmit = e => {
    e.preventDefault();
    const input = $("#" + kind + "-tag");
    const name = input.value.trim().toLowerCase();
    if (!name) return;
    names.add(name);
    input.value = "";
    input.focus();
    loadLibrary();
  };
}
$("#clear-filters").onclick = () => {
  tags.include.clear();
  tags.exclude.clear();
  for (const id of ["search", "media-filter", "collection-filter", "include-tag", "exclude-tag"]) {
    $("#" + id).value = "";
  }
  loadLibrary();
};
$("#search").oninput = () => {
  if ($("#view-library").classList.contains("hidden")) $('.nav-item[data-view="library"]').click();
  else loadLibrary(1, 220);
};
for (const id of ["collection-filter", "media-filter", "sort"]) {
  $("#" + id).onchange = () => loadLibrary();
}
$("#prev-page").onclick = () => loadLibrary(currentPage - 1);
$("#next-page").onclick = () => loadLibrary(currentPage + 1);
$("#retry-library").onclick = () => loadLibrary(currentPage);
$("#retry-options").onclick = loadFilterOptions;

function loadLibrary(page = 1, delay = 0) {
  // Invalidate old work immediately, including during the input debounce.
  clearTimeout(searchTimer);
  libraryRequest?.abort();
  libraryRequest = new AbortController();
  currentPage = page;
  resultsReady = false;
  renderActiveFilters();
  $("#grid").replaceChildren();
  $("#empty").classList.add("hidden");
  $("#load-error").classList.add("hidden");
  $("#result-title").textContent = "Loading…";
  $("#page-info").textContent = "";
  $("#prev-page").disabled = $("#next-page").disabled = $("#export-csv").disabled = true;
  searchTimer = setTimeout(fetchPage, delay, page, libraryRequest.signal);
}

async function fetchPage(page, signal) {
  const params = filterParams();
  params.set("limit", PAGE_SIZE);
  params.set("offset", (page - 1) * PAGE_SIZE);
  try {
    const data = await api("/api/assets?" + params, { signal });
    if (signal.aborted) return;
    const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
    if (page > pages) return loadLibrary(pages); // An edit removed the last result on this page.
    renderFacets(data.facets);
    renderGrid(data.items);
    $("#result-title").textContent = data.total + (data.total === 1 ? " match" : " matches");
    $("#page-info").textContent = page + " / " + pages;
    $("#prev-page").disabled = page === 1;
    $("#next-page").disabled = page === pages;
    resultsReady = true;
    $("#export-csv").disabled = exporting;
  } catch {
    if (signal.aborted) return;
    $("#result-title").textContent = "Results unavailable";
    $("#load-error").classList.remove("hidden");
  }
}

$("#export-csv").onclick = async () => {
  const button = $("#export-csv");
  exporting = button.disabled = true;
  $("span", button).textContent = "Exporting…";
  try {
    const response = await api("/api/assets/export.csv?" + filterParams());
    if (!response.headers.get("content-type")?.startsWith("text/csv")) throw new Error();
    const url = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = url;
    link.download = "assets.csv";
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch {
    toast("CSV download failed. Please try again.", "err");
  } finally {
    exporting = false;
    button.disabled = !resultsReady;
    $("span", button).textContent = "Export all as CSV";
  }
};

function renderGrid(items) {
  $("#empty").classList.toggle("hidden", items.length > 0);
  $("#grid").innerHTML = items.map(a => `
    <div class="card" data-uuid="${a.uuid}">
      <img class="thumb" loading="lazy" src="/api/assets/${a.uuid}/thumb" alt="${esc(a.alt_text || a.title)}">
      <div class="meta">
        <span class="title" title="${esc(a.title)}">${esc(a.title)}</span>
        <span class="sub"><span class="badge">${esc(a.media_type)}</span><span>${fmtBytes(a.size)}</span></span>
        <time class="sub" datetime="${esc(a.created_at)}" title="Created ${esc(a.created_at)}">${new Date(a.created_at).toLocaleString()}</time>
      </div>
    </div>`).join("");
  $$("#grid .card").forEach(c => c.addEventListener("click", () => openAsset(c.dataset.uuid)));
}

function renderFacets(facets) {
  const media = $("#media-filter");
  const value = media.value;
  media.replaceChildren(new Option("All types", ""),
    ...facets.media_types.map(m => new Option(m.value, m.value)));
  if (value && !facets.media_types.some(m => m.value === value)) media.add(new Option(value, value));
  media.value = value;

  $("#facet-tags").replaceChildren(...facets.tags.slice(0, 18).map(({ value, count }) => {
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.innerHTML = `<span>${esc(value)}</span><span class="count">${count}</span>`;
    button.setAttribute("aria-pressed", tags.include.has(value));
    button.onclick = () => {
      if (tags.include.has(value)) tags.include.delete(value);
      else tags.include.add(value);
      loadLibrary();
    };
    li.append(button);
    return li;
  }));
}

// ---------- asset detail drawer ----------
const drawer = $("#drawer");
$("#drawer-close").addEventListener("click", closeDrawer);
$(".drawer-backdrop").addEventListener("click", closeDrawer);
function closeDrawer() { drawer.classList.add("hidden"); document.body.classList.remove("modal-open"); }

async function openAsset(uuid) {
  drawer.classList.remove("hidden");
  document.body.classList.add("modal-open");
  $("#drawer-body").innerHTML = '<p class="muted">Loading...</p>';
  const [d, meta, sim] = await Promise.all([
    api("/api/assets/" + uuid),
    api("/api/assets/" + uuid + "/metadata"),
    api("/api/assets/" + uuid + "/similar"),
  ]);
  const a = d.asset;
  const canEdit = ["admin","editor","contributor"].includes(state.user.role);
  const preview = a.media_type === "image"
    ? `<img class="detail-preview" src="/api/assets/${uuid}/preview" alt="${esc(a.alt_text||a.title)}">`
    : `<img class="detail-preview" src="/api/assets/${uuid}/thumb" alt="${esc(a.title)}">`;
  const dc = a.dublin_core || {};
  $("#drawer-body").innerHTML = `
    ${preview}
    <h2 class="detail-title">${esc(a.title)}</h2>
    <p class="muted">${a.media_type} &middot; ${a.ext?.toUpperCase()} &middot; ${fmtBytes(a.size)} ${a.width?`&middot; ${a.width}&times;${a.height}`:""}</p>
    <div class="btn-row">
      <a class="btn" href="/api/assets/${uuid}/file" download>Download</a>
      ${canEdit?`<button class="btn" id="d-share">Create share link</button>`:""}
      ${["admin","editor"].includes(state.user.role)?`<button class="btn btn-danger" id="d-delete">Delete</button>`:""}
    </div>

    ${canEdit ? `<div class="detail-section"><h4>Edit metadata</h4>
      <div class="edit-grid">
        <label>Title<input id="e-title" value="${esc(a.title)}"></label>
        <label>Description<textarea id="e-description" rows="2">${esc(a.description)}</textarea></label>
        <label>Alt text (accessibility)<input id="e-alt_text" value="${esc(a.alt_text)}"></label>
        <label>Creator<input id="e-dc_creator" value="${esc(a.dc_creator)}"></label>
        <label>Rights / license<input id="e-rights_statement" value="${esc(a.rights_statement)}"></label>
        <label>Retention until<input id="e-retention_until" type="date" value="${esc((a.retention_until||'').slice(0,10))}"></label>
      </div>
      <div class="btn-row"><button class="btn btn-primary" id="d-save">Save changes</button></div></div>` : ""}

    <div class="detail-section"><h4>Tags</h4>
      <div class="tag-row" id="tag-row">
        ${d.tags.map(t => `<span class="tag ${t.source==='ai'?'ai':''}">${esc(t.name)}${canEdit?`<span class="rm" data-tag="${esc(t.name)}">&times;</span>`:""}</span>`).join("")}
        ${canEdit?`<input class="tag-add" id="tag-add" placeholder="+ add tag">`:""}
      </div></div>

    ${sim.items.length?`<div class="detail-section"><h4>Similar assets</h4>
      <div class="similar-strip">${sim.items.slice(0,8).map(s=>`<img src="/api/assets/${s.uuid}/thumb" data-uuid="${s.uuid}" title="${esc(s.title)}">`).join("")}</div></div>`:""}

    <div class="detail-section"><h4>Dublin Core</h4>
      ${Object.entries(dc).filter(([,v])=>v).map(([k,v])=>`<div class="field-row"><span class="k">${k}</span><span class="v">${esc(v)}</span></div>`).join("")}
      <div class="btn-row"><a class="btn btn-ghost" href="/oai?verb=GetRecord&metadataPrefix=oai_dc&identifier=oai::${a.uuid}" target="_blank">View OAI-PMH XML</a></div>
    </div>

    ${Object.keys(meta.exif||{}).length||Object.keys(meta.iptc||{}).length?`<div class="detail-section"><h4>Embedded metadata (EXIF / IPTC)</h4>
      <div class="kv-scroll">${[...Object.entries(meta.iptc||{}),...Object.entries(meta.exif||{})].slice(0,40).map(([k,v])=>`<div class="field-row"><span class="k">${esc(k)}</span><span class="v">${esc(typeof v==='object'?JSON.stringify(v):v)}</span></div>`).join("")}</div></div>`:""}

    ${d.versions.length?`<div class="detail-section"><h4>Versions</h4>${d.versions.map(v=>`<div class="field-row"><span class="k">v${v.version_no}</span><span class="v">${esc(v.note||'')} &middot; ${fmtBytes(v.size)} &middot; ${(v.created_at||'').slice(0,10)}</span></div>`).join("")}</div>`:""}
  `;

  // wire detail actions
  $$("#drawer-body .similar-strip img").forEach(img => img.addEventListener("click", () => openAsset(img.dataset.uuid)));
  if (canEdit) {
    $("#d-save")?.addEventListener("click", async () => {
      const body = {};
      ["title","description","alt_text","dc_creator","rights_statement","retention_until"].forEach(f => { const el = $("#e-"+f); if (el) body[f] = el.value; });
      await api("/api/assets/"+uuid, { method: "PATCH", json: body });
      toast("Saved"); openAsset(uuid); loadLibrary(currentPage);
    });
    $("#tag-add")?.addEventListener("keydown", async (e) => {
      if (e.key === "Enter" && !e.isComposing && e.target.value.trim()) {
        await api("/api/assets/"+uuid+"/tags", { json: { name: e.target.value.trim() } });
        openAsset(uuid); loadFilterOptions(); loadLibrary(currentPage);
      }
    });
    $$("#tag-row .rm").forEach(rm => rm.addEventListener("click", async () => {
      // A tag can be a slash or a dot segment, so keep it out of the URL path.
      const params = new URLSearchParams({ name: rm.dataset.tag });
      await api("/api/assets/"+uuid+"/tags?"+params, { method: "DELETE" });
      openAsset(uuid); loadFilterOptions(); loadLibrary(currentPage);
    }));
    $("#d-share")?.addEventListener("click", async () => {
      const r = await api("/api/shares", { json: { target_type: "asset", target_id: a.id, permission: "download" } });
      await navigator.clipboard?.writeText(r.url).catch(()=>{});
      toast("Share link copied: " + r.url);
    });
  }
  $("#d-delete")?.addEventListener("click", async () => {
    if (!confirm("Delete this asset?")) return;
    await api("/api/assets/"+uuid, { method: "DELETE" });
    toast("Deleted"); closeDrawer(); loadLibrary(currentPage);
  });
}

// ---------- upload ----------
const uploadModal = $("#upload-modal");
$("#btn-upload").addEventListener("click", () => { uploadModal.classList.remove("hidden"); document.body.classList.add("modal-open"); });
function closeUpload() {
  uploadModal.classList.add("hidden");
  document.body.classList.remove("modal-open");
  loadFilterOptions();
  loadLibrary();
}
$("#upload-cancel").addEventListener("click", closeUpload);
$(".modal-backdrop").addEventListener("click", closeUpload);
const dz = $("#dropzone"), fileInput = $("#file-input");
dz.addEventListener("click", () => fileInput.click());
dz.addEventListener("dragover", e => { e.preventDefault(); dz.classList.add("drag"); });
dz.addEventListener("dragleave", () => dz.classList.remove("drag"));
dz.addEventListener("drop", e => { e.preventDefault(); dz.classList.remove("drag"); uploadFiles(e.dataTransfer.files); });
fileInput.addEventListener("change", () => uploadFiles(fileInput.files));

async function uploadFiles(files) {
  const list = $("#upload-list");
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "upload-item"; row.innerHTML = `<span>${esc(file.name)}</span><span>uploading...</span>`;
    list.prepend(row);
    const fd = new FormData(); fd.append("files", file); fd.append("run_ai", $("#ai-toggle").checked);
    try {
      const r = await api("/api/assets", { method: "POST", body: fd });
      const created = r.created[0];
      row.classList.add(created.duplicate ? "dup" : "ok");
      row.lastChild.textContent = created.duplicate ? "duplicate (deduped)" : "done";
    } catch (err) { row.classList.add("err"); row.lastChild.textContent = "failed"; }
  }
}

// ---------- collections ----------
async function loadCollections() {
  const data = await api("/api/collections");
  $("#collection-list").innerHTML = data.collections.map(c =>
    `<div class="collection-card" data-id="${c.id}"><span class="n">${esc(c.name)}</span><span class="muted">${c.asset_count} assets</span><span class="muted">${esc(c.description||"")}</span></div>`).join("")
    || '<p class="muted">No collections yet.</p>';
  $$("#collection-list .collection-card").forEach(card => card.addEventListener("click", () => {
    setCollectionOptions(data.collections);
    $("#collection-filter").value = card.dataset.id;
    $('.nav-item[data-view="library"]').click();
  }));
}
$("#btn-new-collection").addEventListener("click", async () => {
  const name = prompt("Collection name"); if (!name) return;
  await api("/api/collections", { json: { name } }); loadCollections();
});

// ---------- dashboard ----------
async function loadDashboard() {
  const s = await api("/api/stats");
  const cards = [
    ["Total assets", s.total_assets], ["Storage used", fmtBytes(s.total_bytes)],
    ["Saved by dedup", fmtBytes(s.dedup_saved_bytes)], ["Tags", s.tags], ["Collections", s.collections],
    ...Object.entries(s.by_type).map(([k,v]) => [k.charAt(0).toUpperCase()+k.slice(1), v]),
  ];
  $("#stat-cards").innerHTML = cards.map(([l,n]) => `<div class="stat-card"><div class="n">${n}</div><div class="l">${l}</div></div>`).join("");
}
$("#btn-fixity").addEventListener("click", async () => {
  $("#fixity-result").textContent = "Checking...";
  const r = await api("/api/admin/fixity", { method: "POST" });
  $("#fixity-result").textContent = r.ok ? `All ${r.checked} blobs verified. Integrity intact.` : `${r.failures.length} of ${r.checked} failed fixity.`;
});

// ---------- users ----------
async function loadUsers() {
  const data = await api("/api/users");
  $("#user-rows").innerHTML = data.users.map(u =>
    `<tr><td>${esc(u.username)}</td><td>${esc(u.email||"")}</td><td>${u.role}</td><td>${u.is_active?"Yes":"No"}</td><td>${(u.last_login||"").slice(0,16).replace("T"," ")}</td></tr>`).join("");
}
$("#btn-new-user").addEventListener("click", async () => {
  const username = prompt("Username"); if (!username) return;
  const password = prompt("Temporary password"); if (!password) return;
  const role = prompt("Role (admin/editor/contributor/viewer)", "contributor") || "viewer";
  await api("/api/users", { json: { username, password, role } }); loadUsers();
});

// ---------- audit ----------
async function loadAudit() {
  const data = await api("/api/audit");
  $("#audit-rows").innerHTML = data.entries.map(e =>
    `<tr><td>${(e.ts||"").slice(0,19).replace("T"," ")}</td><td>${esc(e.username||"-")}</td><td>${esc(e.action)}</td>
     <td>${esc(e.target_type||"")} ${esc((e.target_id||"").slice(0,8))}</td><td>${esc(e.detail||"")}</td><td>${esc(e.ip||"")}</td></tr>`).join("");
}

// ---------- boot ----------
(async function boot() {
  if (state.token) {
    try { state.user = await api("/api/auth/me"); enterApp(); return; } catch {}
  }
  $("#login").classList.remove("hidden");
})();
