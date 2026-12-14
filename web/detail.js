/* Asset detail. Read requests belong to the open drawer. Writes can finish after it closes. */
const drawer = $("#drawer");
const drawerBody = $("#drawer-body");
let detailRequest;
let returnFocus;

function discardDraft() {
  const dirty = $$(".edit-grid [name]", drawer).some(el => el.value !== el.defaultValue);
  return !dirty || confirm("Discard your unsaved changes?");
}

function closeDrawer(force = false) {
  if (!force && !discardDraft()) return;
  detailRequest?.abort();
  drawer.classList.add("hidden");
  drawerBody.replaceChildren();
  document.body.classList.remove("modal-open");
  returnFocus?.focus({ preventScroll: true });
}
$("#drawer-close").onclick = () => closeDrawer();
$(".drawer-backdrop").onclick = () => closeDrawer();
document.addEventListener("keydown", e => {
  if (e.key === "Escape" && !drawer.classList.contains("hidden")) closeDrawer();
});

async function openAsset(uuid) {
  if (!discardDraft()) return;
  if (drawer.classList.contains("hidden")) returnFocus = document.activeElement;
  detailRequest?.abort();
  detailRequest = new AbortController();
  const { signal } = detailRequest;
  const path = "/api/assets/" + encodeURIComponent(uuid);
  drawer.classList.remove("hidden");
  document.body.classList.add("modal-open");
  $(".drawer-panel").scrollTop = 0;
  $("#drawer-close").focus();
  drawerBody.innerHTML = '<p class="muted" role="status">Loading…</p>';
  try {
    const detail = await api(path, { signal });
    if (signal.aborted) return;
    renderDetail(detail, path, signal);
  } catch {
    if (signal.aborted) return;
    drawerBody.innerHTML = '<p role="alert">Could not load this asset.</p><button class="btn">Retry</button>';
    $("button", drawerBody).onclick = () => openAsset(uuid);
  }
}

function fieldsMarkup(entries) {
  return entries.map(([key, value]) =>
    `<div class="field-row"><span class="k">${esc(key)}</span><span class="v">${esc(typeof value === "object" ? JSON.stringify(value) : value)}</span></div>`
  ).join("");
}

function renderDetail({ asset: a, tags, versions }, path, signal) {
  const canEdit = ["admin", "editor", "contributor"].includes(state.user.role);
  const canDelete = ["admin", "editor"].includes(state.user.role);
  drawerBody.innerHTML = `
    <img class="detail-preview" src="${path}/${a.media_type === "image" ? "preview" : "thumb"}" alt="${esc(a.alt_text || a.title)}">
    <h2 class="detail-title">${esc(a.title)}</h2>
    <p class="muted">${esc(a.media_type)} · ${esc(a.ext?.toUpperCase())} · ${fmtBytes(a.size)}${a.width ? ` · ${a.width}×${a.height}` : ""}</p>
    <div class="btn-row">
      <button class="btn" id="d-download">Download</button>
      ${canEdit ? '<button class="btn" id="d-share">Create share link</button>' : ""}
      ${canDelete ? '<button class="btn btn-danger" id="d-delete">Delete</button>' : ""}
    </div>
    ${canEdit ? `<div class="detail-section"><h4>Edit metadata</h4>
      <form id="metadata-form">
        <div class="edit-grid">
          <label>Title<input id="e-title" name="title"></label>
          <label>Description<textarea id="e-description" name="description" rows="2"></textarea></label>
          <label>Alt text (accessibility)<input id="e-alt_text" name="alt_text"></label>
          <label>Creator<input id="e-dc_creator" name="dc_creator"></label>
          <label>Rights / license<input id="e-rights_statement" name="rights_statement"></label>
          <label>Retention until<input id="e-retention_until" name="retention_until" type="date"></label>
        </div>
        <div class="btn-row"><button class="btn btn-primary" id="d-save">Save changes</button></div>
      </form></div>` : ""}
    <div class="detail-section"><h4>Tags</h4>
      <div class="tag-row" id="tag-row"></div>
      ${canEdit ? '<form id="tag-form" class="btn-row"><input class="tag-add" id="tag-add" aria-label="New tag" placeholder="+ add tag" required><button class="btn">Add tag</button></form>' : ""}
    </div>
    <div id="similar"></div>
    <div class="detail-section"><h4>Dublin Core</h4><div id="dc-fields"></div>
      <div class="btn-row"><a class="btn btn-ghost" href="/oai?verb=GetRecord&metadataPrefix=oai_dc&identifier=oai::${encodeURIComponent(a.uuid)}" target="_blank" rel="noopener">View OAI-PMH XML</a></div>
    </div>
    <div id="embedded"></div>
    ${versions.length ? `<div class="detail-section"><h4>Versions</h4>${fieldsMarkup(versions.map(v => ["v" + v.version_no, (v.note || "") + " · " + (v.created_at || "").slice(0, 10)]))}</div>` : ""}
  `;

  function updateMetadata(asset) {
    $(".detail-title").textContent = asset.title || asset.filename;
    $("#dc-fields").innerHTML = fieldsMarkup(Object.entries(asset.dublin_core || {}).filter(([, v]) => v));
  }
  updateMetadata(a);
  for (const el of $$(".edit-grid [name]")) {
    const value = a[el.name] || "";
    el.defaultValue = el.type === "date" ? value.slice(0, 10) : value;
  }

  // A failed secondary request must never block editing or overwrite the form.
  async function loadSection(id, endpoint, render) {
    const target = $(id);
    try {
      const data = await api(path + endpoint, { signal });
      if (!signal.aborted) render(target, data);
    } catch {
      if (signal.aborted) return;
      target.innerHTML = '<p class="muted">Section unavailable. <button class="btn">Retry</button></p>';
      $("button", target).onclick = () => loadSection(id, endpoint, render);
    }
  }
  loadSection("#embedded", "/metadata", (target, meta) => {
    const entries = [...Object.entries(meta.exif || {}), ...Object.entries(meta.iptc || {})];
    target.innerHTML = entries.length ? `<div class="detail-section"><h4>Embedded metadata (EXIF / IPTC)</h4>
      <div class="kv-scroll">${fieldsMarkup(entries.slice(0, 40))}</div></div>` : "";
  });
  loadSection("#similar", "/similar", (target, { items }) => {
    target.innerHTML = items.length ? `<div class="detail-section"><h4>Similar assets</h4><div class="similar-strip">
      ${items.slice(0, 8).map(s => `<button title="${esc(s.title)}"><img src="/api/assets/${encodeURIComponent(s.uuid)}/thumb" alt="${esc(s.title)}"></button>`).join("")}
      </div></div>` : "";
    $$("button", target).forEach((btn, i) => { btn.onclick = () => openAsset(items[i].uuid); });
  });

  async function run(button, message, action) {
    button.disabled = true;
    try {
      await action();
    } catch (error) {
      if (!signal.aborted) toast(message + " " + error.message, "err");
    } finally {
      button.disabled = false;
    }
  }
  $("#d-download").onclick = e => run(e.currentTarget, "Download failed.", () =>
    downloadFile(path + "/file", a.filename, { signal }));

  function renderTags() {
    $("#tag-row").innerHTML = tags.map(t => `<span class="tag ${t.source === "ai" ? "ai" : ""}">${esc(t.name)}
      ${canEdit ? `<button class="rm" aria-label="Remove tag ${esc(t.name)}" data-tag="${esc(t.name)}">×</button>` : ""}</span>`).join("");
    $$("#tag-row .rm").forEach((btn, i) => { btn.onclick = () => changeTag(tags[i].name, true); });
  }
  renderTags();
  if (!canEdit) return;

  async function changeTag(name, remove) {
    if (!name) return;
    const controls = $$("#tag-form input, #tag-form button, #tag-row button");
    controls.forEach(el => el.disabled = true);
    try {
      const result = remove
        ? await api(path + "/tags?" + new URLSearchParams({ name }), { method: "DELETE" })
        : await api(path + "/tags", { json: { name } });
      refreshCatalog();
      if (signal.aborted) return;
      if (remove) {
        tags = tags.filter(t => t.name !== name);
      } else {
        if (!tags.some(t => t.name === result.name)) tags.push({ name: result.name, source: "manual" });
        $("#tag-add").value = "";
      }
      renderTags();
    } catch (error) {
      if (!signal.aborted) toast("Tag update failed. " + error.message, "err");
    } finally {
      controls.forEach(el => el.disabled = false);
      if (!remove && !signal.aborted) $("#tag-add").focus();
    }
  }
  $("#tag-form").onsubmit = e => {
    e.preventDefault();
    changeTag($("#tag-add").value.trim(), false);
  };

  $("#metadata-form").onsubmit = e => {
    e.preventDefault();
    const inputs = $$(".edit-grid [name]");
    const changes = Object.fromEntries(inputs.filter(el => el.defaultValue !== el.value).map(el => [el.name, el.value]));
    if (!Object.keys(changes).length) return;
    run($("#d-save"), "Save failed.", async () => {
      const updated = await api(path, { method: "PATCH", json: changes });
      loadLibrary(currentPage);
      if (signal.aborted) return;
      for (const el of inputs) {
        if (el.name in changes) el.defaultValue = changes[el.name];
      }
      updateMetadata(updated.asset);
      toast("Saved");
    });
  };
  $("#d-share").onclick = e => run(e.currentTarget, "Share link failed.", async () => {
    const r = await api("/api/shares", { json: { target_type: "asset", target_id: a.id, permission: "download" } });
    if (signal.aborted) return;
    try {
      await navigator.clipboard.writeText(r.url);
      toast("Share link copied");
    } catch {
      if (!signal.aborted) prompt("Copy your share link", r.url);
    }
  });
  if (canDelete) $("#d-delete").onclick = e => {
    if (!confirm("Delete this asset?")) return;
    run(e.currentTarget, "Delete failed.", async () => {
      await api(path, { method: "DELETE" });
      refreshCatalog();
      if (!signal.aborted) { closeDrawer(true); toast("Deleted"); }
    });
  };
}
