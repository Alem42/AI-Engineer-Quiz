/* Keepstack single-page client. Vanilla JS, no build step. */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const state = { token: localStorage.getItem("keepstack_token"), user: null };

// ---------- API helper ----------
async function api(path, { raw = false, json, ...opts } = {}) {
  const headers = opts.headers || {};
  const token = state.token;
  if (token) headers["Authorization"] = "Bearer " + token;
  if (json) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(json); }
  const method = opts.method ?? (json ? "POST" : "GET");
  const res = await fetch(path, { ...opts, method, headers });
  if (res.status === 401 && token && token === state.token && !opts.signal?.aborted) logout(true);
  if (!res.ok) {
    const { detail } = await res.json().catch(() => ({}));
    const message = res.status < 500 && typeof detail === "string" ? detail : "Please try again.";
    throw Object.assign(new Error(message), { status: res.status });
  }
  return raw ? res : res.json();
}

async function downloadFile(path, filename, { csv = false, signal } = {}) {
  const res = await api(path, { raw: true, signal });
  if (csv && !res.headers.get("content-type")?.startsWith("text/csv")) throw new Error("Invalid CSV");
  const blob = await res.blob();
  if (signal?.aborted || !state.token) return;
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
  } catch (error) { $("#login-error").textContent = error.message; $("#login-error").classList.remove("hidden"); }
});
$("#btn-logout").addEventListener("click", () => logout());
function logout(expired = false) {
  clearTimeout(searchTimer);
  libraryRequest?.abort();
  optionsRequest?.abort();
  localStorage.removeItem("keepstack_token"); state.token = null; state.user = null;
  if (expired) sessionStorage.setItem("keepstack_expired", "1");
  // Drop open dialogs, pending work and filters before the next user signs in.
  history.replaceState(null, "", location.pathname);
  location.reload();
}

function enterApp() {
  $("#login").classList.add("hidden"); $("#app").classList.remove("hidden");
  $("#user-label").textContent = `${state.user.username} (${state.user.role})`;
  const isAdmin = state.user.role === "admin";
  $$(".admin-only").forEach(el => el.classList.toggle("hidden", !isAdmin));
  const viewer = state.user.role === "viewer";
  $("#btn-upload").classList.toggle("hidden", viewer);
  $("#btn-new-collection").classList.toggle("hidden", viewer);
  restoreFilters();
  $('.nav-item[data-view="library"]').click();
}

// ---------- navigation ----------
$$(".nav-item").forEach(btn => btn.addEventListener("click", () => {
  $$(".nav-item").forEach(b => b.classList.remove("active")); btn.classList.add("active");
  const view = btn.dataset.view;
  $$(".view").forEach(v => v.classList.add("hidden"));
  $("#view-" + (view === "library" ? "library" : view)).classList.remove("hidden");
  $("#facets").classList.toggle("hidden", view !== "library");
  if (view === "library") { loadFilterOptions(); loadLibrary(currentPage); }
  if (view === "collections") loadCollections();
  if (view === "dashboard") loadDashboard();
  if (view === "users") loadUsers();
  if (view === "audit") loadAudit();
}));

// ---------- library / search ----------
const tags = { include: new Set(), exclude: new Set() };
let searchTimer, libraryRequest, optionsRequest;
let currentPage = 1, resultsReady = false, exporting = false;
let facets, tagChoices = [], displayedItems = [], tableView = false;
let exportLabel = "Export all as CSV";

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

// Keep reloadable filters in the URL fragment. Never include credentials.
function syncFilters() {
  const params = filterParams();
  if (params.get("sort") === "newest") params.delete("sort");
  if (currentPage > 1) params.set("page", currentPage);
  if ($("#page-size").value !== "12") params.set("size", $("#page-size").value);
  if (tableView) params.set("view", "table");
  const hash = params.toString();
  history.replaceState(null, "", location.pathname + (hash ? "#" + hash : ""));
}

function restoreFilters() {
  const params = new URLSearchParams(location.hash.slice(1));
  $("#search").value = (params.get("q") || "").slice(0, 1024);
  for (const [id, key] of [["sort", "sort"], ["page-size", "size"]]) {
    const select = $("#" + id);
    select.value = params.get(key) || "";
    if (!select.value) select.selectedIndex = 0;
  }
  for (const [id, key] of [["collection-filter", "collection_id"], ["media-filter", "media_type"]]) {
    const select = $("#" + id);
    let value = params.get(key) || "";
    if (key === "collection_id" && !/^[1-9]\d{0,17}$/.test(value)) value = "";
    if (value && ![...select.options].some(o => o.value === value)) {
      select.add(new Option(key === "collection_id" ? "Collection #" + value : value, value));
    }
    select.value = value;
  }
  for (const [kind, names] of Object.entries(tags)) {
    names.clear();
    for (const raw of params.getAll(kind + "_tag")) {
      if (raw.trim()) names.add(raw.trim().toLowerCase());
    }
  }
  const page = Number(params.get("page"));
  currentPage = Number.isSafeInteger(page) && page > 0 ? page : 1;
  tableView = params.get("view") === "table";
}

window.addEventListener("hashchange", () => {
  if (!state.user) return;
  restoreFilters();
  $('.nav-item[data-view="library"]').click();
});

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
  facets = null;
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
    tagChoices = tagList.tags.map(t => t.name);
    if (document.activeElement?.matches(".tag-entry input")) document.activeElement.oninput();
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
  const conflicts = [...tags.include].filter(name => tags.exclude.has(name));
  $("#empty-reason").textContent = conflicts.length
    ? "Both required and excluded: " + conflicts.join(", ") + ". Remove one of the conflicting filters."
    : active ? "No matching assets. Try changing your filters or search terms." : "Your library is empty.";
  $("#reset-empty").classList.toggle("hidden", !active);
}

for (const [kind, names] of Object.entries(tags)) {
  const form = $("#" + kind + "-form");
  const input = $("#" + kind + "-tag");
  const menu = $("#" + kind + "-options");
  menu.onmousedown = e => e.preventDefault();
  const close = () => menu.classList.add("hidden");
  function showChoices() {
    const term = input.value.trim().toLowerCase();
    const choices = tagChoices.filter(name => name.includes(term)).slice(0, 60);
    menu.replaceChildren(...choices.map(name => {
      const option = document.createElement("button");
      option.type = "button";
      option.textContent = name;
      option.setAttribute("aria-pressed", names.has(name));
      option.onclick = () => {
        if (names.has(name)) names.delete(name);
        else names.add(name);
        input.value = "";
        input.focus();
        close();
        loadLibrary();
      };
      return option;
    }));
    menu.classList.toggle("hidden", !choices.length);
  }
  input.onfocus = input.oninput = input.onclick = showChoices;
  form.onfocusout = e => { if (!form.contains(e.relatedTarget)) close(); };
  form.onkeydown = e => {
    if (e.key === "Escape") { input.focus(); close(); }
    if (e.key === "ArrowDown" && e.target === input) {
      e.preventDefault();
      showChoices();
      menu.firstElementChild?.focus();
    }
  };
  form.onsubmit = e => {
    e.preventDefault();
    const name = input.value.trim().toLowerCase();
    if (!name) return;
    names.add(name);
    input.value = "";
    input.focus();
    close();
    loadLibrary();
  };
}
$("#reset-empty").onclick = () => $("#clear-filters").click();
$("#clear-filters").onclick = () => {
  tags.include.clear();
  tags.exclude.clear();
  for (const id of ["search", "media-filter", "collection-filter", "include-tag", "exclude-tag"]) {
    $("#" + id).value = "";
  }
  loadLibrary();
};
$("#search").oninput = () => {
  if ($("#view-library").classList.contains("hidden")) {
    currentPage = 1;
    $('.nav-item[data-view="library"]').click();
  }
  else loadLibrary(1, 220);
};
for (const id of ["collection-filter", "media-filter", "sort", "page-size"]) {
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
  syncFilters();
  renderActiveFilters();
  $("#grid").replaceChildren();
  displayedItems = [];
  $("#empty").classList.add("hidden");
  $("#load-error").classList.add("hidden");
  $("#result-title").textContent = "Loading…";
  exportLabel = "Export all as CSV";
  if (!exporting) $("#export-csv span").textContent = exportLabel;
  $("#page-info").textContent = "";
  $("#prev-page").disabled = $("#next-page").disabled = $("#export-csv").disabled = true;
  searchTimer = setTimeout(fetchPage, delay, page, libraryRequest.signal);
}

async function fetchPage(page, signal) {
  const params = filterParams();
  const size = Number($("#page-size").value);
  params.set("limit", size);
  params.set("offset", (page - 1) * size);
  if (facets) params.set("include_facets", "false");
  try {
    const data = await api("/api/assets?" + params, { signal });
    if (signal.aborted) return;
    const pages = Math.max(1, Math.ceil(data.total / size));
    if (page > pages) return loadLibrary(pages); // An edit removed the last result on this page.
    facets = data.facets || facets;
    if (facets) renderFacets(facets);
    renderGrid(data.items);
    $("#result-title").textContent = data.total + (data.total === 1 ? " match" : " matches");
    $("#page-info").textContent = page + " / " + pages;
    $("#prev-page").disabled = page === 1;
    $("#next-page").disabled = page === pages;
    resultsReady = true;
    exportLabel = "Export all " + data.total + " as CSV";
    if (!exporting) $("#export-csv span").textContent = exportLabel;
    $("#export-csv").disabled = exporting;
  } catch (error) {
    if (signal.aborted) return;
    $("#result-title").textContent = error.status === 422 ? error.message : "Results unavailable";
    $("#load-error").classList.remove("hidden");
  }
}

$("#export-csv").onclick = async () => {
  const button = $("#export-csv");
  exporting = button.disabled = true;
  $("span", button).textContent = "Exporting…";
  $("#export-options").open = false;
  try {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "_");
    const params = filterParams();
    if ($("#spreadsheet-safe").checked) params.set("spreadsheet_safe", "true");
    await downloadFile("/api/assets/export.csv?" + params, `assets_${stamp}Z.csv`, { csv: true });
  } catch {
    toast("CSV download failed. Please try again.", "err");
  } finally {
    exporting = false;
    button.disabled = !resultsReady;
    $("span", button).textContent = exportLabel;
  }
};

document.addEventListener("click", e => {
  if (!e.target.closest("#export-options")) $("#export-options").open = false;
});

function setLayout(table) {
  tableView = table;
  syncFilters();
  if (resultsReady) renderGrid(displayedItems);
}
$("#show-cards").onclick = () => setLayout(false);
$("#show-list").onclick = () => setLayout(true);

function renderGrid(items) {
  displayedItems = items;
  const grid = $("#grid");
  $("#empty").classList.toggle("hidden", items.length > 0);
  $("#show-cards").setAttribute("aria-pressed", !tableView);
  $("#show-list").setAttribute("aria-pressed", tableView);
  grid.classList.toggle("list-mode", tableView);
  const words = $("#search").value.match(/[\p{L}\p{N}]+/gu);
  // Match literal alphanumeric terms against raw text, then escape each segment.
  const keyword = words && new RegExp("(" + words.join("|") + ")", "giu");
  function highlight(text) {
    if (!keyword || !text) return esc(text);
    return text.split(keyword).map((part, i) => i % 2 ? `<mark>${esc(part)}</mark>` : esc(part)).join("");
  }
  const html = items.map(a => {
    const title = highlight(a.title || a.filename);
    const image = `<img class="thumb" loading="lazy" src="/api/assets/${encodeURIComponent(a.uuid)}/thumb" alt="">`;
    const media = `<span class="badge">${esc(a.media_type)}</span>`;
    const date = `<time datetime="${esc(a.created_at)}" title="Created ${esc(a.created_at)}">${new Date(a.created_at).toLocaleString()}</time>`;
    const names = [...a.tags].sort((x, y) => Number(tags.include.has(y)) - Number(tags.include.has(x)));
    const visible = tableView ? names : names.slice(0, 3);
    const labels = visible.map(t => `<span>${highlight(t)}</span>`).join("");
    const more = names.length > visible.length ? `<span>+${names.length - visible.length}</span>` : "";
    const badges = `<span class="card-tags" title="${esc(names.join(", "))}">${labels}${more}</span>`;
    if (tableView) return `<tr data-uuid="${esc(a.uuid)}">
      <td><button class="row-title">${image}<span>${title}<small>${highlight(a.filename)}</small></span></button></td>
      <td>${media}</td><td>${badges}</td><td>${fmtBytes(a.size)}</td><td>${date}</td></tr>`;
    return `<button class="card" data-uuid="${esc(a.uuid)}">${image}
      <span class="meta">
        <span class="title" title="${esc(a.title)}">${title}</span>
        <span class="sub">${media}<span>${fmtBytes(a.size)}</span></span>
        <span class="sub">${date}</span>
        ${names.length ? badges : ""}
      </span>
    </button>`;
  }).join("");
  grid.innerHTML = tableView && items.length
    ? `<table class="table"><thead><tr><th>Asset</th><th>Type</th><th>Tags</th><th>Size</th><th>Created</th></tr></thead><tbody>${html}</tbody></table>`
    : html;
  $$("[data-uuid]", grid).forEach(el => el.onclick = () => openAsset(el.dataset.uuid));
  $$("img", grid).forEach(img => {
    img.onerror = () => { img.alt = "Preview unavailable"; img.classList.add("unavailable"); };
  });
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

function refreshCatalog() {
  loadFilterOptions();
  loadLibrary(currentPage);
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
  let changed = false;
  for (const file of files) {
    const row = document.createElement("div");
    row.className = "upload-item"; row.innerHTML = `<span>${esc(file.name)}</span><span>uploading...</span>`;
    list.prepend(row);
    const fd = new FormData(); fd.append("files", file); fd.append("run_ai", $("#ai-toggle").checked);
    try {
      const r = await api("/api/assets", { method: "POST", body: fd });
      const created = r.created[0];
      if (!created.duplicate) changed = true;
      row.classList.add(created.duplicate ? "dup" : "ok");
      row.lastChild.textContent = created.duplicate ? "duplicate (deduped)" : "done";
    } catch (err) { row.classList.add("err"); row.lastChild.textContent = "Failed. " + err.message; }
  }
  fileInput.value = "";
  if (changed && uploadModal.classList.contains("hidden")) {
    loadFilterOptions();
    loadLibrary();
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
    currentPage = 1;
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
  if (sessionStorage.getItem("keepstack_expired")) {
    sessionStorage.removeItem("keepstack_expired");
    $("#login-error").textContent = "Your session expired. Please sign in again.";
    $("#login-error").classList.remove("hidden");
  }
  if (state.token) {
    try { state.user = await api("/api/auth/me"); enterApp(); return; } catch {}
  }
  $("#login").classList.remove("hidden");
})();
