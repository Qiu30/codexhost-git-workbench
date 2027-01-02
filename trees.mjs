import { fileTree } from "./file-tree.mjs";
import { FileTree } from "@pierre/trees";
import { icon, badge, escape, date, sprite, stats, syncCount } from "./ui.mjs";

const groups = { heads: "本地分支", remotes: "远程分支", tags: "标签" };
const states = {
  A: "added",
  D: "deleted",
  M: "modified",
  R: "renamed",
  C: "added",
  "?": "untracked",
};
const baseOptions = {
  itemHeight: 25,
  search: false,
  density: "compact",
  fileTreeSearchMode: "hide-non-matches",
};
const refPath = (ref) => groups[ref.kind] + "/" + ref.name;

export function branchTree(host, repo, selected, favorites, expanded, onSelect, onExpand) {
  const refs = new Map();
  const byPath = {};
  const active = repo.refs.find((ref) => ref.kind === "heads" && ref.name === repo.branch);
  const { behind, ahead } = repo.upstream ?? {};
  const headDecoration = { text: "HEAD", title: "当前分支" };
  if (behind || ahead) {
    headDecoration.parts = [
      { text: syncCount(behind), color: "var(--gw-behind)" },
      { text: syncCount(ahead), color: "var(--gw-ahead)" },
    ];
    if (behind) headDecoration.title += " · 待拉取 " + behind;
    if (ahead) headDecoration.title += " · 待推送 " + ahead;
  }
  const open = new Set(expanded ?? ["本地分支/", "收藏/"]);
  for (const ref of repo.refs) {
    const path = refPath(ref);
    refs.set(path, ref);
    byPath[path] = ref.kind === "tags" ? "gw-Tag" : "gw-GitBranch";
    if (favorites.includes(path)) {
      const pin = "收藏/" + path;
      refs.set(pin, ref);
      byPath[pin] = "gw-Star";
    }
  }
  function addParents(paths, path) {
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1))
      paths.add(path.slice(0, i + 1));
  }
  if (active && !expanded) addParents(open, refPath(active));
  const tree = new FileTree({
    ...baseOptions,
    paths: [...refs.keys()],
    initialExpandedPaths: [...open],
    flattenEmptyDirectories: false,
    rootOrder: ["收藏", ...Object.values(groups)],
    initialExpansion: "closed",
    initialSelectedPaths: selected ? [refPath(selected)] : [],
    icons: { set: "minimal", spriteSheet: sprite(["GitBranch", "Tag", "Star"]), byPath },
    getRowAttributes: (row) => ({
      "data-gw-title": refs.get(row.path)?.name ?? row.path,
      "data-gw-ref": refs.get(row.path)?.kind,
      "data-current": active && refs.get(row.path) === active ? "true" : undefined,
    }),
    unsafeCSS: `
      [data-current=true] {color:var(--trees-accent);font-weight:600}
      [data-current][aria-selected=true] {color:var(--gw-fg);font-weight:400}
      [data-item-section="decoration"] {flex:none;font-size:10px}
      [data-current] [data-item-section="decoration"] > span {
        display:flex; align-items:center; gap:7px; margin-left:clamp(0px, 12cqi - 10px, 14px);
      }
      [data-current] [data-item-section="decoration"] span span:not(:empty) {
        display:inline-flex; align-items:center; gap:2px; font-size:11.5px; font-weight:400;
      }
      [data-current] [data-item-section="decoration"] span span:empty {display:none}
      [data-current] [data-item-section="decoration"] span span::before {
        content:""; width:10px; height:10px; background:currentColor; mask:var(--gw-sync-arrow);
      }
      [data-current] [data-item-section="decoration"] span span:last-child::before {transform:rotate(180deg)}
      @container (max-width:105px) {
        [data-current] [data-item-section="decoration"] > span {gap:2px;margin:0}
        [data-current] [data-item-section="decoration"] span span:not(:empty) {gap:0;font-size:10px}
      }
      [data-item-section="content"] {min-width:0}
    `,
    renderRowDecoration: ({ item }) => {
      const ref = refs.get(item.path);
      if (ref && ref === active) return headDecoration;
      if (ref && favorites.includes(refPath(ref))) return { icon: "gw-Star", title: "已收藏" };
      return null;
    },
    onExpandedChange: () => onExpand(tree.getExpandedPaths()),
    onSelectionChange(paths) {
      const ref = refs.get(paths.at(-1));
      if (ref) onSelect(ref);
    },
  });
  tree.render({ containerWrapper: host });
  return {
    expandAll(open) {
      const paths = new Set();
      if (open) for (const path of refs.keys()) addParents(paths, path);
      tree.setExpandedPaths([...paths]);
      onExpand(tree.getExpandedPaths());
    },
    setSearch: (query) => tree.setSearch(query),
    getExpandedPaths: () => tree.getExpandedPaths(),
    cleanUp: () => tree.cleanUp(),
  };
}

function count(file) {
  return file.binary ? "二进制" : "+" + file.added + " −" + file.removed;
}

export function bindOpen(host, open, singleClick = () => false) {
  function openRow(event) {
    const row = event.composedPath().find((el) => el.dataset?.gwFile !== undefined);
    if (row) open(row.dataset.gwFile);
  }
  host.addEventListener("click", (event) => {
    if (singleClick() || host.closest(".gw-mobile")) openRow(event);
  });
  host.ondblclick = (event) => {
    if (!singleClick() && !host.closest(".gw-mobile")) openRow(event);
  };
  host.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Enter") return;
      const row = event.composedPath().find((el) => el.dataset?.gwFile !== undefined);
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      open(row.dataset.gwFile);
    },
    true,
  );
}

export { states };

export function filePanel(find, action, prefs, save, open) {
  const host = find(".gw-file-tree");
  const info = find(".gw-file-info");
  const details = find(".gw-details");
  const tabs = find(".gw-merge-tabs");
  let data, tree, selected, list;
  const paths = new Map();

  function select(path) {
    selected = paths.get(path);
    action("path").disabled = !selected;
    action("diff").disabled = !selected;
    info.hidden = !selected;
    if (selected) {
      const label = selected.oldPath ? selected.oldPath + " → " + path : path;
      info.title = info.textContent = selected.status + "  " + label + "   " + count(selected);
    }
    for (const row of host.querySelectorAll(".gw-flat"))
      row.classList.toggle("gw-selected", row.dataset.path === path);
  }

  function clear(message) {
    tree?.cleanUp();
    tree = null;
    data = list = null;
    tabs.hidden = true;
    tabs.replaceChildren();
    paths.clear();
    host.textContent = message;
    host.scrollTop = 0;
    select(null);
    details.replaceChildren();
    find(".gw-total").textContent = "变更文件";
    find(".gw-count").textContent = "";
    action("expand-all").disabled = action("collapse-all").disabled = action("view").disabled = true;
  }

  function renderFiles() {
    tree?.cleanUp();
    tree = null;
    host.replaceChildren();
    host.scrollTop = 0;
    const flat = prefs.flat;
    action("view").disabled = false;
    action("view").setAttribute("aria-pressed", String(!flat));
    action("expand-all").disabled = action("collapse-all").disabled =
      flat || !list.some((file) => file.path.includes("/"));
    if (flat) {
      for (const file of list) {
        const row = document.createElement("button");
        row.className = "gw-flat";
        row.dataset.path = file.path;
        row.dataset.gwFile = file.path;
        row.title = file.oldPath ? file.oldPath + " → " + file.path : file.path;
        const index = file.path.lastIndexOf("/") + 1;
        row.innerHTML =
          '<b data-status="' +
          file.status +
          '">' +
          file.status +
          "</b><span>" +
          escape(file.path.slice(index)) +
          "</span><small>" +
          escape(file.path.slice(0, index)) +
          "</small>" +
          (prefs.showStats === false ? "" : stats(file));
        host.append(row);
      }
    } else {
      tree = fileTree(host, paths, prefs, { selected: selected?.path, onSelect: select, states });
    }
    select(selected?.path);
  }
  const showDiff = (path) => open(list, paths.get(path), data);
  bindOpen(host, showDiff, () => list?.[0]?.scope === "remerge");
  action("diff").onclick = () => showDiff(selected.path);
  host.onclick = (e) => {
    const row = e.target.closest(".gw-flat");
    if (row) select(row.dataset.path);
  };
  action("view").onclick = () => {
    prefs.flat = !prefs.flat;
    save();
    renderFiles();
  };
  action("expand-all").onclick = () => tree.expandAll(true);
  action("collapse-all").onclick = () => tree.expandAll(false);
  function splitMessage(raw) {
    const text = (raw ?? "").replace(/\r\n/g, "\n").trimEnd();
    const cut = text.indexOf("\n");
    if (cut < 0) return { subject: text, body: "" };
    return { subject: text.slice(0, cut).trimEnd(), body: text.slice(cut + 1).replace(/^\n+/, "") };
  }

  function renderDetails(commit, refs) {
    const { subject, body } = splitMessage(commit.message);
    const parents = commit.parents
      .map(
        (sha, i) =>
          '<button type="button" class="gw-parent-chip" data-parent="' +
          sha +
          '" title="跳转到' +
          (commit.parents.length > 1 ? "第 " + (i + 1) + " " : "") +
          "父提交 · " +
          sha +
          '"><code>' +
          sha.slice(0, 9) +
          "</code></button>",
      )
      .join("");
    const authorTip = commit.email ? commit.author + " <" + commit.email + ">" : commit.author;
    const committerDiff = commit.committer !== commit.author || commit.time !== commit.committed;
    details.innerHTML = `
      ${commit.total > commit.files.length ? '<div class="gw-detail-note">仅展示前 3000 个文件，统计包含全部文件。</div>' : ""}
      ${
        commit.parents.length > 1
          ? '<div class="gw-base">' +
            icon("GitMerge", 12) +
            "<span>合并提交 · " + commit.total + " 个变更文件 · 相对第一父提交</span><code>" +
            commit.parents[0].slice(0, 9) +
            '</code><span class="gw-merge-summary">正在分析冲突解决…</span></div>'
          : ""
      }
      <div class="gw-detail-msg">
        <div class="gw-detail-subject">${escape(subject)}</div>
        ${body ? '<div class="gw-detail-body">' + escape(body) + "</div>" : ""}
      </div>
      <div class="gw-detail-meta">
        <div class="gw-detail-author">
          <strong class="gw-author-name" title="${escape(authorTip)}">${escape(commit.author)}</strong>
          <time class="gw-detail-time" title="${date(commit.time, true)}">${date(commit.time, true)}</time>
        </div>
        ${
          committerDiff
            ? '<div class="gw-detail-committer">提交者 ' +
              escape(commit.committer) +
              " · " +
              date(commit.committed, true) +
              "</div>"
            : ""
        }
        <div class="gw-detail-refs">
          <span class="gw-meta-group">
            <span class="gw-meta-label">提交</span>
            <button type="button" class="gw-sha-chip" data-act="sha" title="复制完整 SHA · ${commit.sha}"><code>${commit.sha.slice(0, 9)}</code>${icon("Copy", 12)}</button>
          </span>
          <span class="gw-meta-group">
            <span class="gw-meta-label">父提交</span>
            ${parents ? '<span class="gw-parent-list">' + parents + "</span>" : '<span class="gw-root-tag">根提交</span>'}
          </span>
        </div>
        <div class="gw-labels gw-detail-labels"${refs.length ? "" : " hidden"}>${refs.map(badge).join("")}</div>
      </div>`;
  }

  function showFiles(result, remerge = false) {
    paths.clear();
    select(null);
    list = remerge ? result.files.map((f) => ({ ...f, scope: "remerge" })) : data.files;
    find(".gw-total").textContent = (remerge ? "冲突解决 " : "变更文件 ") + result.total;
    find(".gw-count").innerHTML = stats(result);
    for (const file of list) paths.set(file.path, file);
    if (paths.size) renderFiles();
    else {
      tree?.cleanUp();
      tree = null;
      action("expand-all").disabled = action("collapse-all").disabled = action("view").disabled = true;
      host.textContent = "此提交无文件变化";
    }
    for (const button of tabs.children)
      button.setAttribute("aria-pressed", String(button === (remerge ? tabs.lastChild : tabs.firstChild)));
  }

  return {
    clear,
    showMerge(result) {
      const summary = details.querySelector(".gw-merge-summary");
      summary.textContent = result.error ? "读取冲突解决失败：" + result.error
        : !result.supported ? "当前 Git 或合并类型不支持冲突回看"
        : result.total ? "含 " + result.total + " 个冲突解决文件" : "未发现额外合并差异";
      if (!result.total) return;
      tabs.hidden = false;
      tabs.replaceChildren();
      for (const remerge of [false, true]) {
        const button = document.createElement("button");
        button.textContent = remerge ? "冲突解决 (" + result.total + ")" : "全部改动 (" + data.total + ")";
        button.setAttribute("aria-pressed", String(!remerge));
        button.onclick = () => showFiles(remerge ? result : data, remerge);
        tabs.append(button);
      }
    },
    redraw() {
      if (data && paths.size) renderFiles();
    },
    path: () => selected?.path,
    updateRefs(refs) {
      const box = details.querySelector(".gw-detail-labels");
      if (!box) return;
      box.hidden = !refs.length;
      box.innerHTML = refs.map(badge).join("");
    },
    render(commit, refs) {
      clear("");
      data = commit;
      showFiles(commit);
      renderDetails(data, refs);
      details.scrollTop = 0;
    },
  };
}

export { refPath };
