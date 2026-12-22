import { FileTree } from "@pierre/trees";
import { baseOptions, states, bindOpen } from "./trees.mjs";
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

export function changeTree(host, files, selected, select, expanded, onExpand) {
  const list = [...files.values()];
  const roots = list[0].scope ? Object.values(scopes) : [];
  const counts = new Map(
    roots.map((label) => [label + "/", list.filter((f) => scopes[f.scope] === label).length]),
  );
  const tree = new FileTree({
    ...baseOptions,
    paths: [...files.keys()],
    rootOrder: roots,
    icons: { set: "standard", colored: true },
    initialExpansion: expanded ? "closed" : "open",
    initialExpandedPaths: expanded,
    initialSelectedPaths: [selected],
    flattenEmptyDirectories: false,
    gitStatus: list
      .filter((f) => states[f.status])
      .map((f) => ({ path: fileKey(f), status: states[f.status] })),
    getRowAttributes: (row) => ({
      "data-gw-file": files.has(row.path) ? row.path : undefined,
      "data-gw-title": files.get(row.path)?.path,
    }),
    renderRowDecoration({ item }) {
      const file = files.get(item.path);
      if (!file) return counts.has(item.path) ? { text: String(counts.get(item.path)) } : null;
      return {
        text: file.binary
          ? "二进制"
          : file.added == null
            ? file.status === "U"
              ? "冲突"
              : "新增"
            : "+" + file.added + "  −" + file.removed,
      };
    },
    onSelectionChange(items) {
      select(items.at(-1));
    },
    onExpandedChange() {
      onExpand?.(tree.getExpandedPaths());
    },
  });
  tree.render({ containerWrapper: host });
  return tree;
}

export function localChanges(find, action, invoke, open, notify, preview) {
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
  let expanded;
  const show = (path) => open(list, files.get(path));
  preview.onExpand(() => open(list, files.get(selected), null, true));
  bindOpen(host, show);

  function select(path) {
    const file = files.get(path);
    selected = file && path;
    if (file) preview.show(file);
    else preview.clear();
  }

  function update(force = false, refreshPreview = false) {
    const changed = new Set(tracked.map((f) => f.path)).size;
    const n = changed + (total ?? 0);
    number.textContent = error || untrackedError ? "!" : n ? n.toLocaleString() : "";
    wip.hidden = !n;
    wip.querySelector("small").textContent = n.toLocaleString() + " 个文件";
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
    const next = tracked.filter((f) => f.path.toLowerCase().includes(needle)).concat(extra);
    // A focus refresh must not replace the tree between the clicks of a double-click.
    if (!force && tree && JSON.stringify(list) === JSON.stringify(next)) {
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
    tree = changeTree(host, files, selected, select, expanded, (paths) => {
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
    update();
  }

  async function refresh() {
    if (!repo) return;
    const id = ++revision;
    loading = true;
    scanUntracked();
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
    loading = false;
    update(false, true);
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
    update,
    reset(next) {
      revision++;
      scan++;
      clearTimeout(delay);
      tree?.cleanUp();
      tree = null;
      repo = next;
      files.clear();
      loading = false;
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
