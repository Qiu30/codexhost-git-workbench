import { createCommitBox } from "./commit-box.mjs";
import { fileTree } from "./file-tree.mjs";
import { states } from "./trees.mjs";
import { escape, icon } from "./ui.mjs";

export const scopes = {
  conflict: "合并冲突",
  working: "未暂存",
  staged: "已暂存",
  untracked: "未跟踪",
};
export const comparisons = {
  working: "暂存区 → 工作区",
  staged: "HEAD → 暂存区",
  untracked: "空文件 → 工作区",
  conflict: "需要解决合并冲突",
};
const pageSize = 500;
const RENDER_LIMIT = 500;
const ROLLBACK_MAX = 5000;
const UNTRACKED_AUTO_HIDE = 20;

export const fileKey = (f) => (scopes[f.scope] ? scopes[f.scope] + "/" + f.path : f.path);

export function changeTree(host, files, prefs, selected, onSelect, expanded, onExpand) {
  const roots = scopes[files.values().next().value.scope] ? Object.values(scopes) : [];
  return fileTree(host, files, prefs, { roots, selected, onSelect, expanded, onExpand, states });
}

function combineState(list) {
  let checked = 0,
    unchecked = 0;
  for (const item of list) {
    if (item.checkState === "checked") checked++;
    else if (item.checkState === "unchecked") unchecked++;
    else return "partial";
  }
  if (checked === list.length) return "checked";
  if (unchecked === list.length) return "unchecked";
  return "partial";
}

function triCheckboxHtml(state, label, disabled) {
  const aria = state === "partial" ? "mixed" : String(state === "checked");
  const glyph =
    state === "checked"
      ? '<svg viewBox="0 0 12 12" fill="none"><path d="M2.4 6.2L4.9 8.7L9.6 3.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'
      : state === "partial"
        ? '<svg viewBox="0 0 12 12" fill="none"><path d="M2.8 6H9.2" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>'
        : "";
  return (
    '<button type="button" class="gw-tri" role="checkbox" aria-checked="' +
    aria +
    '" aria-label="' +
    escape(label) +
    '" title="' +
    escape(label) +
    '" data-state="' +
    state +
    '"' +
    (disabled ? " disabled" : "") +
    '><span class="gw-tri-box" aria-hidden="true">' +
    glyph +
    "</span></button>"
  );
}

function diffBarsHtml(item) {
  if (item.binary || item.status === "?" || item.status === "U") return "";
  const added = item.added ?? 0;
  const removed = item.removed ?? 0;
  const total = added + removed;
  if (!total) return "";
  const active = Math.min(5, total);
  let addCount = Math.round((added / total) * active);
  if (added > 0 && addCount === 0) addCount = 1;
  if (removed > 0 && addCount === active && active > 1) addCount = active - 1;
  const delCount = active - addCount;
  const mutedCount = 5 - active;
  return (
    '<span class="gw-bars" aria-hidden="true">' +
    '<i class="gw-bar-add"></i>'.repeat(addCount) +
    '<i class="gw-bar-del"></i>'.repeat(delCount) +
    '<i class="gw-bar-nil"></i>'.repeat(mutedCount) +
    "</span>"
  );
}

function buildDirTree(items, compact) {
  const root = { dirs: new Map(), files: [] };
  for (const item of items) {
    const parts = item.path.split("/");
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let child = node.dirs.get(seg);
      if (!child) {
        child = { name: seg, path: parts.slice(0, i + 1).join("/"), dirs: new Map(), files: [] };
        node.dirs.set(seg, child);
      }
      node = child;
    }
    node.files.push(item);
  }
  function finalize(dir) {
    const subdirs = [...dir.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(finalize);
    const files = [...dir.files].sort((a, b) => a.path.localeCompare(b.path));
    if (compact && subdirs.length === 1 && files.length === 0 && dir.name) {
      const only = subdirs[0];
      return {
        name: dir.name + "/" + only.name,
        path: only.path,
        subdirs: only.subdirs,
        files: only.files,
        allItems: only.allItems,
        checkState: only.checkState,
      };
    }
    const allItems = [...subdirs.flatMap((d) => d.allItems), ...files];
    return {
      name: dir.name ?? "",
      path: dir.path ?? "",
      subdirs,
      files,
      allItems,
      checkState: combineState(allItems),
    };
  }
  return finalize(root);
}

export function localChanges(find, action, invoke, review, notify, preview, prefs, save, getSync, getSession) {
  const panel = find(".gw-local");
  const host = find(".gw-local-tree");
  const foot = find(".gw-local-foot");
  const footHint = find(".gw-foot-hint");
  const search = find(".gw-local-list input");
  const wip = action("wip");
  const number = find(".gw-number");
  const viewBtn = action("local-view");
  const expandBtn = action("local-expand-all");
  const collapseBtn = action("local-collapse-all");
  const rollbackBtn = action("local-rollback");
  const searchBar = find(".gw-local-search");
  const searchBtn = action("local-search-toggle");

  const collapsed = new Set();
  const expandedGroups = new Set();
  const selectedKeys = new Set();
  let tracked = [],
    extra = [],
    reviewList = [],
    itemsByKey = new Map(),
    groupsByKey = new Map();
  let selected, selectionAnchor, repo, total, count, error, untrackedError, delay;
  let revision = 0,
    scan = 0,
    skip = 0,
    untrackedSkip = 0,
    untrackedQuery = "",
    loading = false,
    mutating = false,
    untrackedCapped = false,
    untrackedRevealed = false,
    lastSignature = "";
  let changed = 0;
  let mobile = false;

  const show = (key) => {
    const item = itemsByKey.get(key);
    if (item) review.open(reviewList, item.file);
  };
  preview.onExpand(() => {
    const item = itemsByKey.get(selected);
    if (item) review.open(reviewList, item.file, null, true);
  });

  function buildUnified(needle) {
    const conflicts = [];
    const byPath = new Map();
    for (const f of tracked) {
      if (needle && !f.path.toLowerCase().includes(needle)) continue;
      if (f.scope === "conflict") {
        conflicts.push({
          key: "conflict:" + f.path,
          group: "conflict",
          path: f.path,
          status: "U",
          checkState: "unchecked",
          file: f,
          paths: [f.path],
        });
        continue;
      }
      let entry = byPath.get(f.path);
      if (!entry) {
        entry = { path: f.path, staged: null, working: null };
        byPath.set(f.path, entry);
      }
      if (f.scope === "staged") entry.staged = f;
      else entry.working = f;
    }
    const changes = [];
    for (const entry of byPath.values()) {
      const { path, staged, working } = entry;
      const checkState = staged && working ? "partial" : staged ? "checked" : "unchecked";
      const primary = working ?? staged;
      const pathSet = new Set([path]);
      if (staged?.status === "R") pathSet.add(staged.oldPath);
      if (working?.status === "R") pathSet.add(working.oldPath);
      changes.push({
        key: "change:" + path,
        group: "changes",
        path,
        oldPath: primary.oldPath,
        status: primary.status,
        binary: !!(staged?.binary || working?.binary),
        added: (staged?.added ?? 0) + (working?.added ?? 0),
        removed: (staged?.removed ?? 0) + (working?.removed ?? 0),
        checkState,
        file: primary,
        stagedFile: staged,
        workingFile: working,
        paths: [...pathSet],
      });
    }
    const untracked = [];
    for (const f of extra) {
      if (needle && !f.path.toLowerCase().includes(needle)) continue;
      untracked.push({
        key: "untracked:" + f.path,
        group: "untracked",
        path: f.path,
        status: "?",
        checkState: "unchecked",
        file: f,
        paths: [f.path],
      });
    }
    return { conflicts, changes, untracked };
  }

  function counts() {
    let staged = 0,
      working = 0,
      conflict = 0;
    for (const f of tracked) {
      if (f.scope === "staged") staged++;
      else if (f.scope === "working") working++;
      else if (f.scope === "conflict") conflict++;
    }
    return { staged, working, conflict, untracked: total ?? 0, untrackedMany: untrackedCapped };
  }

  const commitBox = createCommitBox({
    find,
    action,
    invoke,
    notify,
    prefs,
    save,
    getSync,
    getSession,
    getState: () => ({
      repo,
      busy: mutating || !!getSync?.()?.isBusy(),
      counts: counts(),
      stagedPaths: tracked.filter((f) => f.scope === "staged").map((f) => f.path),
    }),
    setBusy(value) {
      mutating = value;
      syncBusy();
    },
  });

  function syncBusy() {
    commitBox.update();
    const busy = mutating || !!getSync?.()?.isBusy();
    find(".gw-workspace").disabled = busy;
    syncToolbarIcons();
    for (const tri of host.querySelectorAll(".gw-tri")) tri.disabled = busy;
  }

  function syncSelectedDom() {
    for (const el of host.querySelectorAll(".gw-ct-file"))
      el.setAttribute("aria-selected", String(selectedKeys.has(el.dataset.gwFile)));
  }

  function select(key, { toggle = false, range = false, preserveMulti = false } = {}) {
    if (!key || !itemsByKey.has(key)) {
      selected = null;
      selectionAnchor = null;
      selectedKeys.clear();
      syncSelectedDom();
      if (!mobile) preview.clear();
      return;
    }
    if (range && selectionAnchor) {
      const rows = [...host.querySelectorAll(".gw-ct-file")].map((el) => el.dataset.gwFile);
      const a = rows.indexOf(selectionAnchor);
      const b = rows.indexOf(key);
      if (a >= 0 && b >= 0) {
        selectedKeys.clear();
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) selectedKeys.add(rows[i]);
        selected = key;
      } else {
        selectedKeys.clear();
        selectedKeys.add(key);
        selected = selectionAnchor = key;
      }
    } else if (toggle) {
      if (selectedKeys.has(key)) {
        selectedKeys.delete(key);
        if (selected === key) selected = [...selectedKeys].at(-1) ?? null;
      } else {
        selectedKeys.add(key);
        selected = key;
      }
      selectionAnchor = key;
    } else if (preserveMulti) {
      for (const k of [...selectedKeys]) if (!itemsByKey.has(k)) selectedKeys.delete(k);
      if (!selectedKeys.size) selectedKeys.add(key);
      selected = itemsByKey.has(selected) ? selected : [...selectedKeys].at(-1) ?? key;
    } else {
      selectedKeys.clear();
      selectedKeys.add(key);
      selected = selectionAnchor = key;
    }
    syncSelectedDom();
    if (mobile) return;
    const item = itemsByKey.get(selected);
    if (!item) return preview.clear();
    const activeKey = selected;
    review.whenUncovered(() => {
      if (!panel.hidden && !prefs.closed && selected === activeKey) preview.show(item.file);
    });
  }

  function updateCount(n, failed, plus = false) {
    const suffix = plus ? "+" : "";
    number.textContent = failed ? "!" : n ? n.toLocaleString() + suffix : "";
    wip.hidden = !n;
    wip.querySelector("small").textContent = n.toLocaleString() + suffix + " 个文件";
  }

  function syncToolbarIcons() {
    viewBtn.setAttribute("aria-pressed", String(!prefs.localFlat));
    searchBtn.setAttribute("aria-pressed", String(!searchBar.hidden || !!search.value));
    const keys = prefs.localFlat || search.value.trim() ? [] : [...groupsByKey.keys()];
    expandBtn.disabled = !keys.some((key) => collapsed.has(key));
    collapseBtn.disabled = !keys.some((key) => !collapsed.has(key));
    const busy = mutating || !!getSync?.()?.isBusy();
    action("local-refresh").disabled = busy || loading;
    rollbackBtn.disabled = busy || loading || !!repo?.inProgress || !!error ||
      tracked.some((f) => f.scope === "conflict") || !(tracked.length || total || untrackedCapped);
  }

  function renderFileRow(item, depth, showDirHint, disabled) {
    const slash = item.path.lastIndexOf("/");
    const name = slash >= 0 ? item.path.slice(slash + 1) : item.path;
    const dirHint = showDirHint && slash >= 0 ? item.path.slice(0, slash) : "";
    const statText =
      prefs.showStats === false || item.status === "?" || item.status === "U"
        ? ""
        : item.binary
          ? '<span class="gw-ct-bin">二进制</span>'
          : (item.added ? '<span class="gw-plus">+' + item.added + "</span>" : "") +
            (item.removed ? '<span class="gw-minus">−' + item.removed + "</span>" : "");
    const title = item.oldPath ? item.oldPath + " → " + item.path : item.path;
    const aria = (item.checkState === "checked" ? "取消暂存 " : "暂存 ") + item.path;
    return (
      '<div class="gw-ct-row gw-ct-file" role="treeitem" tabindex="-1" data-gw-file="' +
      escape(item.key) +
      '" data-gw-title="' +
      escape(title) +
      '" data-status="' +
      item.status +
      '" aria-selected="' +
      String(selectedKeys.has(item.key)) +
      '" style="--depth:' +
      depth +
      '">' +
      '<span class="gw-ct-spacer"></span>' +
      triCheckboxHtml(item.checkState, aria, disabled) +
      '<span class="gw-ct-ico">' +
      icon("FileText", 13) +
      "</span>" +
      '<span class="gw-ct-name">' +
      escape(name) +
      (dirHint ? '<small class="gw-ct-dirhint">' + escape(dirHint) + "</small>" : "") +
      "</span>" +
      (statText ? '<span class="gw-ct-stats">' + statText + "</span>" : "") +
      (prefs.showStats === false ? "" : diffBarsHtml(item)) +
      "</div>"
    );
  }

  function renderDirNode(groupKey, dir, depth, disabled, searching) {
    const key = groupKey + "/dir:" + dir.path;
    const isCollapsed = !searching && collapsed.has(key);
    groupsByKey.set(key, {
      group: groupKey,
      label: dir.path,
      items: dir.allItems,
      checkState: dir.checkState,
      isRoot: false,
    });
    const aria = (dir.checkState === "checked" ? "取消暂存目录 " : "暂存目录 ") + dir.path;
    let html =
      '<div class="gw-ct-row gw-ct-dir" role="treeitem" tabindex="-1" data-gw-group="' +
      escape(key) +
      '" aria-expanded="' +
      String(!isCollapsed) +
      '" style="--depth:' +
      depth +
      '">' +
      '<span class="gw-ct-chev">' +
      icon(isCollapsed ? "ChevronRight" : "ChevronDown", 12) +
      "</span>" +
      triCheckboxHtml(dir.checkState, aria, disabled) +
      '<span class="gw-ct-ico gw-ct-folder">' +
      icon("Folder", 13) +
      "</span>" +
      '<span class="gw-ct-dirname" title="' +
      escape(dir.path) +
      '">' +
      escape(dir.name) +
      "</span>" +
      "</div>";
    if (!isCollapsed) {
      for (const sub of dir.subdirs) html += renderDirNode(groupKey, sub, depth + 1, disabled, searching);
      for (const file of dir.files) html += renderFileRow(file, depth + 1, false, disabled);
    }
    return html;
  }

  function renderSection(groupKey, title, items, totalCount, disabled, searching) {
    if (!items.length) return "";
    const isCollapsed = !searching && collapsed.has(groupKey);
    const state = combineState(items);
    const partialPage =
      groupKey === "untracked" && !searching && (totalCount ?? items.length) > items.length;
    const capped = !isCollapsed && !expandedGroups.has(groupKey) && items.length > RENDER_LIMIT;
    const visible = capped ? items.slice(0, RENDER_LIMIT) : items;
    groupsByKey.set(groupKey, {
      group: groupKey,
      label: title,
      items,
      checkState: state,
      isRoot: true,
      partialPage,
    });
    const countLabel = partialPage
      ? items.length + " / " + totalCount.toLocaleString() + " 个文件"
      : items.length.toLocaleString() + " 个文件";
    const showHideBtn =
      groupKey === "untracked" && !searching && untrackedRevealed && (totalCount ?? items.length) > UNTRACKED_AUTO_HIDE;
    let html =
      '<div class="gw-ct-row gw-ct-group" role="treeitem" tabindex="-1" data-gw-group="' +
      groupKey +
      '" data-kind="' +
      groupKey +
      '" aria-expanded="' +
      String(!isCollapsed) +
      '" style="--depth:0">' +
      '<span class="gw-ct-chev">' +
      icon(isCollapsed ? "ChevronRight" : "ChevronDown", 12) +
      "</span>" +
      triCheckboxHtml(state, (state === "checked" ? "取消暂存 " : "暂存 ") + title, disabled) +
      '<span class="gw-ct-gtitle">' +
      escape(title) +
      "</span>" +
      '<span class="gw-ct-gcount">' +
      escape(countLabel) +
      "</span>" +
      (showHideBtn ? '<button type="button" class="gw-ct-action gw-ct-hide" data-gw-hide-untracked="true" title="收起未跟踪文件列表">隐藏</button>' : "") +
      "</div>";
    if (!isCollapsed) {
      if (prefs.localFlat) {
        for (const item of visible) html += renderFileRow(item, 1, true, disabled);
      } else {
        const tree = buildDirTree(visible, prefs.compact !== false);
        for (const sub of tree.subdirs) html += renderDirNode(groupKey, sub, 1, disabled, searching);
        for (const file of tree.files) html += renderFileRow(file, 1, false, disabled);
      }
      if (capped) {
        html +=
          '<button type="button" class="gw-ct-more" data-gw-expand="' +
          groupKey +
          '">仅显示前 ' +
          RENDER_LIMIT.toLocaleString() +
          " / " +
          items.length.toLocaleString() +
          " 个文件 · 点击展开全部（建议用上方搜索过滤）</button>";
      }
    }
    return html;
  }

  function renderHiddenUntracked() {
    return (
      '<div class="gw-ct-row gw-ct-group gw-ct-untracked-hidden" role="treeitem" tabindex="-1" data-gw-reveal-untracked="true" data-kind="untracked" aria-expanded="false" style="--depth:0">' +
      '<span class="gw-ct-chev">' +
      icon("ChevronRight", 12) +
      "</span>" +
      '<span class="gw-ct-ico gw-ct-folder">' +
      icon("Folder", 13) +
      "</span>" +
      '<span class="gw-ct-gtitle">未跟踪</span>' +
      '<span class="gw-ct-gcount">超过 ' +
      UNTRACKED_AUTO_HIDE +
      " 个文件</span>" +
      '<button type="button" class="gw-ct-action" data-gw-reveal-untracked="true">点击加载</button>' +
      "</div>"
    );
  }

  function update(force = false, refreshPreview = false) {
    updateCount(
      changed + (untrackedCapped ? UNTRACKED_AUTO_HIDE : (total ?? 0)),
      error || untrackedError,
      untrackedCapped,
    );
    commitBox.update();
    if (panel.hidden) return;

    const paged = !untrackedCapped && count > pageSize;
    foot.hidden = !paged && !untrackedError;
    if (!foot.hidden) {
      footHint.textContent = untrackedError
        ? "未跟踪文件读取失败"
        : "未跟踪文件 " + (total ?? 0).toLocaleString();
      find(".gw-page").textContent = paged
        ? 1 + skip / pageSize + " / " + Math.ceil(count / pageSize)
        : "";
      action("older").hidden = action("newer").hidden = !paged;
      action("older").disabled = !skip;
      action("newer").disabled = skip + pageSize >= count;
    }

    const needle = search.value.trim().toLowerCase();
    const { conflicts, changes, untracked } = buildUnified(needle);
    const allItems = [...conflicts, ...changes, ...untracked];
    const busy = mutating || !!getSync?.()?.isBusy();
    const sig = [
      prefs.localFlat ? 1 : 0,
      prefs.compact === false ? 0 : 1,
      prefs.showStats === false ? 0 : 1,
      needle,
      total ?? "",
      untrackedCapped ? 1 : 0,
      untrackedRevealed ? 1 : 0,
      error ?? "",
      untrackedError ?? "",
      [...collapsed].sort().join(","),
      [...expandedGroups].sort().join(","),
      ...allItems.map(
        (i) =>
          `${i.key}\0${i.status}\0${i.checkState}\0${i.added ?? 0}\0${i.removed ?? 0}\0${i.binary ? 1 : 0}`,
      ),
    ].join("\n");

    if (!force && sig === lastSignature) {
      syncToolbarIcons();
      for (const tri of host.querySelectorAll(".gw-tri")) tri.disabled = busy;
      if (refreshPreview && selected) select(selected, { preserveMulti: true });
      return;
    }
    lastSignature = sig;

    reviewList = allItems.map((i) => i.file);
    itemsByKey = new Map(allItems.map((i) => [i.key, i]));
    groupsByKey = new Map();

    const scrollTop = host.scrollTop;
    if (!allItems.length && !untrackedCapped) {
      host.innerHTML =
        '<div class="gw-ct-empty">' +
        escape(
          error ||
            untrackedError ||
            (loading ? "读取变更中…" : needle ? "没有匹配的文件" : "工作区干净"),
        ) +
        "</div>";
      syncToolbarIcons();
      select(null);
      return;
    }

    for (const k of [...selectedKeys]) if (!itemsByKey.has(k)) selectedKeys.delete(k);
    if (!allItems.length) {
      selected = selectionAnchor = null;
      selectedKeys.clear();
    } else if (!selectedKeys.size) {
      selected = selectionAnchor = allItems[0].key;
      selectedKeys.add(selected);
    } else if (!itemsByKey.has(selected)) {
      selected = [...selectedKeys].at(-1);
    }
    const searching = !!needle;
    host.innerHTML =
      renderSection("conflict", "合并冲突", conflicts, conflicts.length, busy, searching) +
      renderSection("changes", "更改", changes, changes.length, busy, searching) +
      (untrackedCapped && !searching
        ? renderHiddenUntracked()
        : renderSection("untracked", "未跟踪", untracked, total, busy, searching));
    if (scrollTop && !searching) host.scrollTop = scrollTop;
    syncToolbarIcons();
    select(selected, { preserveMulti: true });
  }

  async function scanUntracked(silent = false) {
    const id = ++scan;
    const query = search.value.trim();
    const pageSkip = skip;
    const usePeek = !untrackedRevealed && !query && !pageSkip;
    try {
      const result = await invoke(
        "untracked",
        usePeek ? { peek: UNTRACKED_AUTO_HIDE } : { limit: pageSize, skip: pageSkip, query },
      );
      if (id !== scan) return;
      untrackedError = null;
      if (result.capped) {
        untrackedCapped = true;
        total = null;
        count = null;
        extra = [];
        untrackedQuery = "";
        untrackedSkip = 0;
      } else {
        untrackedCapped = false;
        total = result.total;
        count = result.count;
        if (!query && total <= UNTRACKED_AUTO_HIDE) untrackedRevealed = false;
        if (pageSkip && pageSkip >= count) {
          skip = 0;
          return scanUntracked(silent);
        }
        extra = result.paths.map((path) => ({ path, status: "?", scope: "untracked" }));
        untrackedQuery = query;
        untrackedSkip = pageSkip;
      }
    } catch (e) {
      if (id !== scan) return;
      untrackedError = e.message;
      untrackedCapped = false;
      extra = [];
      untrackedQuery = "";
      untrackedSkip = 0;
      if (!silent) notify("未跟踪文件读取失败：" + e.message);
    }
    if (!loading) update();
  }

  async function refresh(silent = false) {
    if (!repo) return;
    const id = ++revision;
    if (panel.hidden) {
      try {
        const n = await invoke("changeCount");
        if (revision === id) updateCount(n);
      } catch (e) {
        if (revision !== id) return;
        updateCount(0, true);
        if (!silent) notify("读取变更数量失败：" + e.message);
      }
      return;
    }
    loading = true;
    syncToolbarIcons();
    const untracked = scanUntracked(silent);
    try {
      const rows = await invoke("changes");
      if (revision !== id) return;
      tracked = rows;
      error = null;
    } catch (e) {
      if (revision !== id) return;
      tracked = [];
      error = "变更读取失败：" + e.message;
      if (!silent) notify(error);
    }
    await untracked;
    if (revision !== id) return;
    loading = false;
    changed = new Set(tracked.map((f) => f.path)).size;
    update(false, true);
    review.refreshLocal();
  }

  async function mutate(method, params, okText) {
    if (!repo || mutating || getSync?.()?.isBusy()) return;
    mutating = true;
    syncBusy();
    try {
      await invoke(method, params);
      if (okText) notify(okText);
      await refresh(true);
    } catch (e) {
      notify(e.message);
    } finally {
      mutating = false;
      syncBusy();
    }
  }

  function toggleItems(items, nextChecked) {
    const set = new Set();
    for (const item of items) {
      if (nextChecked && item.checkState === "checked") continue;
      if (!nextChecked && item.checkState === "unchecked") continue;
      for (const p of item.paths) set.add(p);
    }
    const paths = [...set];
    if (!paths.length) return;
    mutate(nextChecked ? "stage" : "unstage", { paths });
  }

  async function confirmDiscard(items, label) {
    const paths = items.filter((i) => i.workingFile).map((i) => i.path);
    if (!paths.length) return;
    const ok = await getSync().confirmAction({
      title: "丢弃工作区更改",
      route: paths.length > 1 ? label + "（" + paths.length + " 个文件）" : label,
      text: "将永久丢弃这些文件未暂存的修改并恢复到暂存区状态，此操作不可撤销。",
      button: "确认丢弃",
      danger: true,
    });
    if (ok) await mutate("discard", { paths }, "已丢弃工作区更改");
  }

  function rollbackSummary({ restored, unstaged, deleted }) {
    return [restored && "恢复 " + restored + " 个", unstaged && "取消暂存 " + unstaged + " 个",
      deleted && "删除 " + deleted + " 个"].filter(Boolean).join(" · ");
  }

  function openRollback(targets = []) {
    if (rollbackBtn.disabled) return;
    const rendered = new Set([...host.querySelectorAll("[data-gw-file]")].map((el) => el.dataset.gwFile));
    const preselect = new Set(targets.filter((item) => rendered.has(item.key)).map((item) => item.key));
    const { changes, untracked } = buildUnified("");
    // 搜索结果可能在未筛选列表的 500 条之外，优先展示右键选中的项目。
    changes.sort((a, b) => Number(preselect.has(b.key)) - Number(preselect.has(a.key)));
    const isNew = (item) =>
      ["A", "C"].includes(item.stagedFile?.status) || (!item.stagedFile && item.workingFile?.status === "A");
    const renameOf = (item) => (item.stagedFile?.status === "R" ? item.stagedFile : null);
    for (const item of changes) item.checkState = preselect.has(item.key) ? "checked" : "unchecked";
    let showAll = expandedGroups.has("changes");
    const partialUntracked = !!(untrackedQuery || untrackedSkip);
    let more = untrackedCapped || (total ?? 0) > untracked.length;
    let fetching = false;
    let offset = partialUntracked ? 0 : untracked.length;

    getSync().openRollback((content, confirm, valid) => {
      content.innerHTML = `
        <div class="gw-rb-all"></div>
        <div class="gw-rb-tree"></div>
        <label class="gw-command-check"><input type="checkbox">同时删除磁盘上的新建/未跟踪文件</label>
        <div class="gw-rb-summary" aria-live="polite"></div>`;
      const all = content.querySelector(".gw-rb-all");
      const tree = content.querySelector(".gw-rb-tree");
      const removeLabel = content.querySelector(".gw-command-check");
      const remove = removeLabel.querySelector("input");
      const summary = content.querySelector(".gw-rb-summary");
      let rows, planned;
      const pendingUntracked = new Set(
        targets.filter((item) => item.status === "?" && preselect.has(item.key)).map((item) => item.key),
      );

      function planItem(item) {
        if (item.status === "?") return { path: item.path, action: "delete", oldPath: null };
        if (isNew(item)) {
          const action = remove.checked && item.workingFile?.status !== "D" ? "delete" : "unstage";
          return { path: item.path, action, oldPath: null };
        }
        return { path: item.path, action: "restore", oldPath: renameOf(item)?.oldPath ?? null };
      }

      function draw() {
        rows = [];
        const visible = showAll ? changes : changes.slice(0, RENDER_LIMIT);
        const available = remove.checked ? visible.concat(untracked) : visible;
        const chosen = available.filter((item) => item.checkState === "checked");
        planned = chosen.map(planItem);
        function row(items, label, depth, disabled, suffix = "") {
          const id = rows.push(items) - 1;
          const state = items.length ? combineState(items) : "unchecked";
          return `<div class="gw-rb-row" data-row="${id}" style="--depth:${depth}">
            ${triCheckboxHtml(state, label, disabled || !items.length)}
            <span title="${escape(label)}">${escape(label)}</span>${suffix}</div>`;
        }
        function children(dir, depth, disabled) {
          let html = "";
          for (const child of dir.subdirs) {
            html += row(child.allItems, child.name, depth, disabled, icon("Folder", 14));
            html += children(child, depth + 1, disabled);
          }
          for (const item of dir.files) {
            const staged = item.stagedFile;
            const rename = renameOf(item);
            const label = rename ? rename.oldPath + " → " + item.path : item.path.split("/").at(-1);
            const status = rename ? "重命名" : staged?.status === "C" ? "复制" :
              isNew(item) ? "新增" : item.status === "D" ? "删除" :
              item.status === "?" ? "" : staged ? item.workingFile ? "部分暂存" : "已暂存" : "修改";
            html += row([item], label, depth, disabled,
              '<small>' + status + '</small>' + diffBarsHtml(item));
          }
          return html;
        }
        const limited = visible.length < changes.length || more;
        all.innerHTML = row(available, "全选当前可见项", 0, false,
          "<small>已选 " + chosen.length + (limited ? " / " + available.length + " 个可选" : " 个") + "</small>");
        const scroll = tree.scrollTop;
        tree.innerHTML = row(visible, "更改 (" + visible.length + ")", 0, false) +
          children(buildDirTree(visible, prefs.compact !== false), 1, false) +
          (changes.length > visible.length
            ? `<button type="button" data-more>全选仅含前 ${RENDER_LIMIT} 项 · 展开全部 ${changes.length} 项</button>` : "") +
          row(untracked, "未跟踪 (" + untracked.length + ")", 0, !remove.checked) +
          (more ? '<button type="button" data-load' + (fetching ? ' disabled>加载中…' : '>加载未跟踪文件') + '</button>' : "") +
          children(buildDirTree(untracked, prefs.compact !== false), 1, !remove.checked);
        tree.scrollTop = scroll;
        const hasNewOrUntracked = changes.some(isNew) || untracked.length > 0 || more;
        removeLabel.hidden = !hasNewOrUntracked;
        if (!hasNewOrUntracked && remove.checked) remove.checked = false;
        const overLimit = planned.length > ROLLBACK_MAX;
        let restored = 0, unstaged = 0, deleted = 0;
        for (const item of planned) {
          if (item.action === "restore") restored++;
          else if (item.action === "unstage") unstaged++;
          else deleted++;
        }
        summary.classList.toggle("gw-rb-danger", overLimit || deleted > 0);
        summary.textContent = overLimit
          ? "最多一次回滚 " + ROLLBACK_MAX.toLocaleString() + " 个文件，当前已选 " +
            planned.length.toLocaleString() + " 个，请缩小选择范围。"
          : planned.length
            ? rollbackSummary({ restored, deleted, unstaged }) +
              (deleted ? "。将删除磁盘文件，操作不可撤销。" : restored ? "。将覆盖本地修改，操作不可撤销。" : "（不删磁盘文件）。")
            : "请选择要回滚的文件" + (!remove.checked && pendingUntracked.size ? "，删除未跟踪文件需先勾选上方开关" : "");
        confirm.textContent = "回滚 " + planned.length + " 个文件";
        confirm.disabled = !planned.length || overLimit;
      }

      remove.onchange = () => {
        if (!remove.checked) {
          for (const item of untracked) item.checkState = "unchecked";
        } else if (pendingUntracked.size) {
          for (const item of untracked) {
            if (pendingUntracked.has(item.key)) item.checkState = "checked";
          }
          pendingUntracked.clear();
        }
        draw();
      };
      content.onclick = async (event) => {
        const row = event.target.closest("[data-row]");
        if (row) {
          const box = row.querySelector(".gw-tri");
          if (box.disabled) return;
          const state = box.dataset.state === "checked" ? "unchecked" : "checked";
          for (const item of rows[row.dataset.row]) item.checkState = state;
          draw();
          content.querySelector('[data-row="' + row.dataset.row + '"] button').focus({ preventScroll: true });
        } else if (event.target.hasAttribute("data-more")) {
          showAll = true;
          draw();
        } else if (event.target.hasAttribute("data-load")) {
          fetching = true;
          draw();
          try {
            const page = await invoke("untracked", { limit: pageSize, skip: offset });
            if (!valid()) return;
            const known = new Set(untracked.map((item) => item.path));
            for (const path of page.paths) {
              if (!known.has(path)) untracked.push({ path, status: "?", checkState: "unchecked" });
            }
            offset += page.paths.length;
            more = offset < page.total;
            fetching = false;
            draw();
          } catch (error) {
            if (!valid()) return;
            fetching = false;
            draw();
            tree.querySelector("[data-load]").textContent = "加载失败，点击重试：" + error.message;
          }
        }
      };
      draw();
      (pendingUntracked.size ? remove : all.querySelector("button:enabled") ?? remove).focus();
      return () => ({ items: planned, deleteNew: remove.checked });
    }, rollbackSummary);
  }

  rollbackBtn.onclick = () => {
    const picked = [...selectedKeys].map((k) => itemsByKey.get(k)).filter(Boolean);
    openRollback(picked);
  };

  host.onclick = (event) => {
    if (event.target.closest("[data-gw-reveal-untracked]")) {
      const btn = host.querySelector(".gw-ct-untracked-hidden .gw-ct-action");
      if (btn) {
        btn.disabled = true;
        btn.textContent = "加载中…";
      }
      untrackedRevealed = true;
      skip = 0;
      scanUntracked();
      return;
    }
    if (event.target.closest("[data-gw-hide-untracked]")) {
      event.stopPropagation();
      untrackedRevealed = false;
      skip = 0;
      scanUntracked();
      return;
    }
    const expandMore = event.target.closest("[data-gw-expand]");
    if (expandMore) {
      expandedGroups.add(expandMore.dataset.gwExpand);
      update(true);
      return;
    }
    const tri = event.target.closest(".gw-tri");
    if (tri) {
      event.stopPropagation();
      if (tri.disabled) return;
      const nextChecked = tri.dataset.state !== "checked";
      const fileRow = tri.closest(".gw-ct-file");
      if (fileRow) {
        const item = itemsByKey.get(fileRow.dataset.gwFile);
        if (item) toggleItems([item], nextChecked);
        return;
      }
      const groupRow = tri.closest("[data-gw-group]");
      if (groupRow) {
        const grp = groupsByKey.get(groupRow.dataset.gwGroup);
        if (grp) toggleItems(grp.items, nextChecked);
      }
      return;
    }
    const fileRow = event.target.closest(".gw-ct-file");
    if (fileRow) {
      const key = fileRow.dataset.gwFile;
      if (!mobile && (event.ctrlKey || event.metaKey)) select(key, { toggle: true });
      else if (!mobile && event.shiftKey) select(key, { range: true });
      else select(key);
      if (mobile) show(key);
      return;
    }
    const groupRow = event.target.closest("[data-gw-group]");
    if (groupRow && !search.value.trim()) {
      const key = groupRow.dataset.gwGroup;
      if (collapsed.has(key)) collapsed.delete(key);
      else collapsed.add(key);
      update(true);
    }
  };
  host.ondblclick = (event) => {
    if (mobile || event.target.closest(".gw-tri")) return;
    const fileRow = event.target.closest(".gw-ct-file");
    if (fileRow) show(fileRow.dataset.gwFile);
  };

  host.onkeydown = (event) => {
    const rows = [...host.querySelectorAll(".gw-ct-row")];
    if (!rows.length) return;
    const cur = event.target.closest(".gw-ct-row");
    const i = rows.indexOf(cur);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next =
        rows[Math.max(0, Math.min(rows.length - 1, (i < 0 ? 0 : i) + (event.key === "ArrowDown" ? 1 : -1)))];
      next.focus();
      if (next.dataset.gwFile) select(next.dataset.gwFile, { range: !mobile && event.shiftKey });
      return;
    }
    if ((event.key === "Enter" || event.key === " ") && cur?.dataset.gwRevealUntracked) {
      event.preventDefault();
      untrackedRevealed = true;
      skip = 0;
      scanUntracked();
      return;
    }
    if (event.key === "Enter" && cur?.dataset.gwFile) {
      event.preventDefault();
      show(cur.dataset.gwFile);
      return;
    }
    if (event.key === " " && cur) {
      event.preventDefault();
      cur.querySelector(".gw-tri")?.click();
    }
  };

  host.oncontextmenu = (event) => {
    if (!repo || mutating || getSync?.()?.isBusy()) return;
    const sync = getSync?.();
    if (event.target.closest(".gw-ct-untracked-hidden") && !rollbackBtn.disabled) {
      event.preventDefault();
      sync.openMenu(event.clientX, event.clientY, [["Undo2", "回滚更改…", () => openRollback(), null, true]]);
      return;
    }
    const fileRow = event.target.closest(".gw-ct-file");
    const groupRow = event.target.closest("[data-gw-group]");
    let targetItems,
      label,
      groupKey,
      singleItem = null;
    if (fileRow) {
      const key = fileRow.dataset.gwFile;
      const clicked = itemsByKey.get(key);
      if (!clicked) return;
      if (selectedKeys.size > 1 && selectedKeys.has(key)) {
        targetItems = [...selectedKeys].map((k) => itemsByKey.get(k)).filter(Boolean);
        label = targetItems.length + " 个文件";
        const groups = new Set(targetItems.map((i) => i.group));
        groupKey = groups.size === 1 ? targetItems[0].group : "mixed";
      } else {
        singleItem = clicked;
        targetItems = [clicked];
        label = clicked.path;
        groupKey = clicked.group;
      }
    } else if (groupRow) {
      const grp = groupsByKey.get(groupRow.dataset.gwGroup);
      if (!grp || !grp.items.length) return;
      targetItems = grp.items;
      label = grp.label;
      groupKey = grp.group;
    } else return;

    event.preventDefault();
    const items = [];
    if (groupKey === "conflict") {
      items.push(["Check", "标记为已解决（暂存）", () => toggleItems(targetItems, true)]);
    } else if (groupKey === "untracked") {
      items.push(["Plus", "暂存", () => toggleItems(targetItems, true)]);
    } else {
      const hasUnstaged = targetItems.some((i) => i.checkState !== "checked");
      const hasStaged = targetItems.some((i) => i.checkState !== "unchecked");
      if (hasUnstaged)
        items.push([
          "Plus",
          hasStaged && singleItem ? "暂存剩余改动" : "暂存",
          () => toggleItems(targetItems, true),
        ]);
      if (hasStaged) items.push(["Minus", "取消暂存", () => toggleItems(targetItems, false)]);
      if (singleItem?.stagedFile && singleItem?.workingFile) {
        items.push(["FileDiff", "查看已暂存差异", () => preview.show(singleItem.stagedFile)]);
        items.push(null);
        items.push([
          "RotateCcw",
          "仅丢弃未暂存更改…",
          () => confirmDiscard(targetItems, label),
          null,
          true,
        ]);
      }
    }
    if (!rollbackBtn.disabled) {
      if (!(singleItem?.stagedFile && singleItem?.workingFile)) items.push(null);
      items.push(["Undo2", "回滚更改…", () => openRollback(targetItems), null, true]);
    }
    if (items.length) sync.openMenu(event.clientX, event.clientY, items);
  };

  function closeSearch() {
    search.value = "";
    searchBar.hidden = true;
    search.oninput();
    searchBtn.focus();
  }
  searchBtn.onclick = () => {
    searchBar.hidden = !searchBar.hidden;
    if (!searchBar.hidden) search.focus();
    syncToolbarIcons();
  };
  action("local-search-close").onclick = closeSearch;
  search.onkeydown = (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeSearch();
    }
  };
  search.oninput = () => {
    syncToolbarIcons();
    clearTimeout(delay);
    skip = 0;
    delay = setTimeout(() => {
      scanUntracked();
      update();
    }, 180);
  };
  for (const [id, step] of [
    ["older", -1],
    ["newer", 1],
  ]) {
    action(id).title = step < 0 ? "上一页" : "下一页";
    action(id).onclick = () => {
      skip += step * pageSize;
      scanUntracked();
    };
  }
  action("local-refresh").onclick = () => refresh(false);
  viewBtn.onclick = () => {
    prefs.localFlat = !prefs.localFlat;
    save?.();
    update(true);
  };
  expandBtn.onclick = () => {
    collapsed.clear();
    update(true);
  };
  collapseBtn.onclick = () => {
    for (const key of groupsByKey.keys()) collapsed.add(key);
    update(true);
  };

  return {
    refresh,
    syncBusy,
    setCount(n) {
      updateCount(n, false);
    },
    updateRepo(next) {
      repo = next;
      commitBox.syncRepo(next);
      syncBusy();
    },
    setMobile(value) {
      mobile = value;
      if (mobile) preview.clear();
      else if (selected) select(selected);
    },
    redraw() {
      syncBusy();
      if (!panel.hidden) update(true);
    },
    reset(next) {
      revision++;
      scan++;
      clearTimeout(delay);
      const sameRoot = next && repo?.root === next.root;
      repo = next;
      itemsByKey.clear();
      groupsByKey.clear();
      loading = false;
      changed = 0;
      lastSignature = "";
      selected = selectionAnchor = error = untrackedError = total = count = undefined;
      selectedKeys.clear();
      number.textContent = search.value = "";
      searchBar.hidden = true;
      skip = 0;
      untrackedSkip = 0;
      untrackedQuery = "";
      tracked = [];
      extra = [];
      reviewList = [];
      wip.hidden = true;
      host.replaceChildren();
      preview.clear();
      if (!sameRoot) {
        collapsed.clear();
        expandedGroups.clear();
        untrackedRevealed = false;
      }
      untrackedCapped = false;
      commitBox.reset(next, sameRoot);
      syncBusy();
      if (repo) refresh();
    },
  };
}
