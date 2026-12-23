import { fileTree } from "./file-tree.mjs";
import { states, bindOpen } from "./trees.mjs";
import { icon } from "./ui.mjs";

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

export const fileKey = (f) => (f.scope ? scopes[f.scope] + "/" + f.path : f.path);

export function changeTree(host, files, prefs, selected, onSelect, expanded, onExpand) {
  const roots = files.values().next().value.scope ? Object.values(scopes) : [];
  return fileTree(host, files, prefs, { roots, selected, onSelect, expanded, onExpand, states });
}

export function localChanges(find, action, invoke, review, notify, preview, prefs) {
  const panel = find(".gw-local");
  const host = find(".gw-local-tree");
  const search = find(".gw-local-list input");
  const browse = action("browse");
  const wip = action("wip");
  const number = find(".gw-number");
  let tracked = [],
    extra = [],
    list = [],
    files = new Map();
  let tree, selected, repo, total, count, error, untrackedError, delay;
  let revision = 0,
    scan = 0,
    skip = 0,
    browsing = false,
    loading = false;
  let expanded, focusTimer;
  let changed = 0;
  let mobile = false;
  const show = (path) => review.open(list, files.get(path));
  preview.onExpand(() => review.open(list, files.get(selected), null, true));
  bindOpen(host, show);

  function select(path) {
    const file = files.get(path);
    selected = file && path;
    if (mobile) return;
    if (!file) return preview.clear();
    review.whenUncovered(() => {
      if (!panel.hidden && !prefs.closed && selected === path) preview.show(file);
    });
  }

  function updateCount(n, failed) {
    number.textContent = failed ? "!" : n ? n.toLocaleString() : "";
    wip.hidden = !n;
    wip.querySelector("small").textContent = n.toLocaleString() + " 个文件";
  }

  function update(force = false, refreshPreview = false) {
    updateCount(changed + (total ?? 0), error || untrackedError);
    if (panel.hidden) return;
    browse.textContent = untrackedError
      ? "重试读取未跟踪文件"
      : "未跟踪文件 " +
        (total === undefined ? "…" : total.toLocaleString()) +
        (total ? (browsing ? " · 收起" : " · 浏览") : "");
    browse.title = untrackedError ?? browse.textContent;
    browse.disabled = !total && !untrackedError;
    const paged = browsing && count > pageSize;
    find(".gw-page").textContent = paged
      ? 1 + skip / pageSize + " / " + Math.ceil(count / pageSize)
      : "";
    action("older").hidden = action("newer").hidden = !paged;
    action("older").disabled = !skip;
    action("newer").disabled = skip + pageSize >= count;
    const needle = search.value.trim().toLowerCase();
    let next = needle ? tracked.filter((f) => f.path.toLowerCase().includes(needle)) : tracked;
    if (extra.length) next = next.concat(extra);
    // A focus refresh must not replace the tree between the clicks of a double-click.
    const sameRow = (file, i) => {
      const prior = list[i];
      return (
        file === prior ||
        (file.path === prior.path &&
          file.scope === prior.scope &&
          file.status === prior.status &&
          file.oldPath === prior.oldPath &&
          file.added === prior.added &&
          file.removed === prior.removed &&
          file.binary === prior.binary &&
          file.submodule === prior.submodule)
      );
    };
    if (!force && tree && list.length === next.length && next.every(sameRow)) {
      if (refreshPreview && selected) select(selected);
      return;
    }
    list = next;
    files = new Map(list.map((f) => [fileKey(f), f]));
    const viewport = () =>
      host
        .querySelector("file-tree-container")
        ?.shadowRoot?.querySelector("[data-file-tree-virtualized-scroll]");
    const scroll = viewport()?.scrollTop;
    tree?.cleanUp();
    tree = null;
    host.replaceChildren();
    action("local-expand").disabled = !list.length;
    if (!list.length) {
      host.textContent =
        error ||
        untrackedError ||
        (loading
          ? "读取变更中…"
          : needle
            ? "没有匹配的文件"
            : total
              ? "点击下方「浏览」查看未跟踪文件"
              : total === undefined
                ? "正在检查未跟踪文件…"
                : "工作区干净");
      select(null);
      return;
    }
    selected = files.has(selected) ? selected : files.keys().next().value;
    tree = changeTree(host, files, prefs, selected, select, expanded, (paths) => {
      expanded = paths;
    });
    if (scroll && viewport() && !search.value.trim()) viewport().scrollTop = scroll;
    select(selected);
  }

  async function scanUntracked() {
    const id = ++scan;
    try {
      const result = await invoke("untracked", {
        limit: browsing ? pageSize : 0,
        skip,
        query: search.value.trim(),
      });
      if (id !== scan) return;
      untrackedError = null;
      total = result.total;
      count = result.count;
      if (skip && skip >= count) {
        skip = 0;
        return scanUntracked();
      }
      extra = result.paths.map((path) => ({ path, status: "?", scope: "untracked" }));
    } catch (e) {
      if (id !== scan) return;
      untrackedError = e.message;
      extra = [];
      notify("未跟踪文件读取失败：" + e.message);
    }
    if (!loading) update();
  }

  async function refresh() {
    if (!repo) return;
    clearTimeout(focusTimer);
    const id = ++revision;
    if (panel.hidden) {
      try {
        const count = await invoke("changeCount");
        if (revision === id) updateCount(count);
      } catch (e) {
        if (revision !== id) return;
        updateCount(0, true);
        notify("读取变更数量失败：" + e.message);
      }
      return;
    }
    loading = true;
    const untracked = scanUntracked();
    try {
      const rows = await invoke("changes");
      if (revision !== id) return;
      tracked = rows;
      error = null;
    } catch (e) {
      if (revision !== id) return;
      tracked = [];
      error = "变更读取失败：" + e.message;
      notify(error);
    }
    await untracked;
    if (revision !== id) return;
    loading = false;
    changed = new Set(tracked.map((f) => f.path)).size;
    update(false, true);
    review.refreshLocal();
  }

  browse.onclick = () => {
    if (!untrackedError) browsing = !browsing;
    expanded = undefined;
    skip = 0;
    scanUntracked();
  };
  search.oninput = () => {
    clearTimeout(delay);
    skip = 0;
    expanded = undefined;
    delay = setTimeout(() => {
      browsing = !!search.value.trim();
      scanUntracked();
    }, 200);
  };
  for (const [id, step] of [
    ["older", -1],
    ["newer", 1],
  ]) {
    action(id).title = step < 0 ? "上一页" : "下一页";
    action(id).onclick = () => {
      skip += step * pageSize;
      expanded = undefined;
      scanUntracked();
    };
  }
  action("local-refresh").onclick = refresh;
  action("local-expand").onclick = () => {
    const collapse = tree.getExpandedPaths().length > 0;
    expanded = collapse ? [] : undefined;
    action("local-expand").title = collapse ? "展开分组" : "折叠分组";
    action("local-expand").innerHTML = icon(collapse ? "ChevronsUpDown" : "ChevronsDownUp");
    update(true);
  };
  return {
    refresh,
    setMobile(value) {
      mobile = value;
      if (mobile) preview.clear();
      else if (selected) select(selected);
    },
    onFocus() {
      if (!repo) return;
      clearTimeout(focusTimer);
      focusTimer = setTimeout(() => {
        if (!prefs.closed) refresh();
      }, 120);
    },
    redraw() {
      expanded = undefined;
      if (!panel.hidden) update(true);
      else {
        tree?.cleanUp();
        tree = null;
      }
    },
    reset(next) {
      revision++;
      scan++;
      clearTimeout(delay);
      clearTimeout(focusTimer);
      tree?.cleanUp();
      tree = null;
      repo = next;
      files.clear();
      loading = false;
      changed = 0;
      expanded = selected = error = untrackedError = total = undefined;
      number.textContent = search.value = "";
      browsing = false;
      action("local-expand").title = "折叠分组";
      action("local-expand").innerHTML = icon("ChevronsDownUp");
      skip = 0;
      tracked = [];
      extra = [];
      list = [];
      wip.hidden = true;
      host.replaceChildren();
      preview.clear();
      if (repo) refresh();
    },
  };
}
