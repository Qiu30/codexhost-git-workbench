import { layout, icon, escape } from "./ui.mjs";
import { setupLayout } from "./layout.mjs";
import { setupMobile } from "./mobile.mjs";
import { branchTree, filePanel, refPath } from "./trees.mjs";
import { commitLog } from "./log.mjs";
import { localChanges } from "./changes.mjs";
import { mountDiff } from "./diff.mjs";
import { setupReview } from "./review.mjs";
import { setupSync } from "./actions.mjs";
import { setupTurnLinks } from "./turns.mjs";

export function activate(api) {
  const bottom = document.querySelector("[data-shell-bottom]");
  if (!bottom) throw new Error("当前 Web 布局没有底部区域");
  const { container: root } = api.dom.mount(bottom);
  root.className = "git-wb";
  root.innerHTML = layout();
  const find = (selector) => root.querySelector(selector);
  const action = (id) => find('[data-act="' + id + '"]');
  const status = find(".gw-status");
  const body = find(".gw-body");
  const local = find(".gw-local");
  const notice = find(".gw-notice");
  const query = find(".gw-query");
  const author = find(".gw-author input");
  const filter = find(".gw-refs input");
  const prefs = {};
  let session, repo, tree, selected, currentSha, panes, expanded, log, files, changes, hideNotice;
  let working = false,
    review,
    sync;
  let revision = 0,
    more = false,
    loading = false,
    debounce,
    saveTimer;
  const cache = new Map();
  const alive = (id) => revision === id && !api.signal.aborted;
  const invoke = (method, params) =>
    api.backend.invoke(method, { cwd: repo?.root ?? session.cwd, ...params });

  function notify(message) {
    notice.hidden = false;
    notice.textContent = message;
    clearTimeout(hideNotice);
    hideNotice = setTimeout(() => (notice.hidden = true), 3800);
  }
  function showTab(next) {
    review.reset();
    working = next;
    root.classList.toggle("gw-working", next);
    action("history").setAttribute("aria-pressed", String(!next));
    action("changes").setAttribute("aria-pressed", String(next));
    body.hidden = next || !status.hidden;
    local.hidden = !next || !status.hidden;
    if (!local.hidden) changes.refresh();
  }

  function showStatus(text, loading = false) {
    root.classList.toggle("gw-idle", !!text && !loading);
    status.textContent = text;
    status.hidden = !text;
    body.hidden = !!text || working;
    local.hidden = !!text || !working;
    action("history").disabled = action("changes").disabled = !!text;
  }
  function remoteHint() {
    return prefs.turnDiff === false
      ? "在工作台设置中开启「在工作台查看 AI 改动」"
      : "点击改动卡片中的文件名或 ↗，查看该轮 AI 改动";
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      api.storage.set(prefs).catch((error) => {
        if (!api.signal.aborted) console.error("[git-workbench] 保存布局失败", error);
      });
    }, 180);
  }
  function favorites() {
    return prefs.pins?.[repo.root] ?? [];
  }
  function updateScope() {
    const head = selected?.kind === "head";
    action("head").setAttribute("aria-pressed", String(head));
    action("head").disabled = !repo.head;
    action("all").setAttribute("aria-pressed", String(!selected));
    action("star").disabled = !selected || head || !!selected.exclude;
    action("star").setAttribute(
      "aria-pressed",
      String(!!selected && favorites().includes(refPath(selected))),
    );
    const scope = selected?.name ?? "全部分支";
    action("scope").title = selected ? "清除筛选 · " + scope : "选择分支";
    action("scope").innerHTML =
      icon("GitBranch", 14) +
      "<span>" +
      escape(scope) +
      "</span>" +
      (selected ? icon("X", 12) : "");
  }
  function renderTree() {
    const host = find(".gw-ref-tree");
    tree?.cleanUp();
    host.replaceChildren();
    tree = branchTree(
      host,
      repo,
      selected?.kind === "head" || selected?.exclude ? null : selected,
      favorites(),
      expanded,
      (ref) => setScope(ref, false),
      (paths) => {
        expanded = paths;
        prefs.tree = { root: repo.root, paths };
        save();
      },
    );
    if (filter.value) tree.setSearch(filter.value);
  }
  function setScope(ref, rebuild = true) {
    selected = ref;
    panes.show("log");
    if (rebuild) renderTree();
    updateScope();
    startLog();
  }

  async function inspect(keep = true) {
    review.reset();
    clearTimeout(debounce);
    const id = ++revision;
    more = false;
    const prior = repo;
    sync.reset(null);
    repo = null;
    changes.reset(null);
    currentSha = null;
    cache.clear();
    tree?.cleanUp();
    tree = null;
    files.clear("");
    find(".gw-repo").textContent = find(".gw-head").textContent = "";
    find(".gw-repo").title = find(".gw-head").title = "";
    action("refresh").disabled = !session?.cwd || session.isRemote;
    if (action("refresh").disabled) {
      showStatus(session?.isRemote ? remoteHint() : "打开本地项目会话以查看 Git 历史");
      return;
    }
    showStatus("正在读取仓库…", true);
    try {
      const result = await invoke("repository");
      if (!alive(id)) return;
      if (!result) return showStatus("当前目录不在 Git 仓库中");
      repo = result;
      const head = repo.branch || (repo.head ? "HEAD · " + repo.head.slice(0, 9) : "尚未提交");
      find(".gw-repo").textContent = repo.name;
      find(".gw-repo").title = repo.root;
      find(".gw-head").textContent = find(".gw-head").title = head;
      sync.reset(repo);
      repo.bySha = new Map();
      for (const ref of repo.refs) {
        if (!repo.bySha.has(ref.sha)) repo.bySha.set(ref.sha, []);
        const labels = repo.bySha.get(ref.sha);
        if (ref.kind === "heads" && ref.name === repo.branch) labels.unshift(ref);
        else labels.push(ref);
      }
      if (!keep || prior?.root !== repo.root) {
        selected = null;
        filter.value = query.value = author.value = "";
        expanded = prefs.tree?.root === repo.root ? prefs.tree.paths : undefined;
      } else if (selected?.exclude) {
        selected = rangeScope(selected.kind);
      } else if (selected) {
        selected =
          selected.kind === "head"
            ? headScope()
            : repo.refs.find((ref) => ref.kind === selected.kind && ref.name === selected.name);
      }
      showStatus("");
      changes.reset(repo);
      renderTree();
      updateScope();
      startLog();
    } catch (error) {
      if (alive(id)) showStatus("读取仓库失败：" + error.message);
    }
  }
  function headScope() {
    return { kind: "head", name: "HEAD", sha: repo.head };
  }
  function rangeScope(kind) {
    if (!repo.upstream?.sha) return null;
    const ahead = kind === "ahead";
    return {
      kind,
      name: ahead ? "待推送" : "待拉取",
      sha: ahead ? repo.head : repo.upstream.sha,
      exclude: ahead ? repo.upstream.sha : repo.head,
    };
  }

  function startLog() {
    clearTimeout(debounce);
    revision++;
    currentSha = null;
    const filtered = !!(query.value.trim() || author.value.trim());
    find(".gw-history").classList.toggle(
      "gw-filtered",
      filtered || !!selected?.exclude || !!(selected && selected.sha !== repo.head),
    );
    more = true;
    loading = false;
    files.clear("请选择提交");
    log.reset(repo, filtered);
    loadMore();
  }
  async function loadMore() {
    if (!more || loading || prefs.closed || !repo) return;
    const id = revision;
    loading = true;
    const skip = log.count;
    log.message("正在加载…");
    try {
      const result = await invoke("history", {
        head: repo.head,
        tip: selected?.sha ?? "",
        exclude: selected?.exclude ?? "",
        query: query.value.trim(),
        author: author.value.trim(),
        skip,
      });
      if (!alive(id)) return;
      more = result.more;
      log.append(result.commits, !skip);
      log.message(more ? "向下滚动加载更多" : log.count ? "已显示全部提交" : "没有匹配的提交");
    } catch (error) {
      if (alive(id)) log.message("加载历史失败：" + error.message, loadMore);
    } finally {
      if (alive(id)) loading = false;
    }
  }
  function jumpToCommit(sha) {
    showTab(false);
    if (!log.jump(sha)) {
      query.value = sha;
      author.value = "";
      setScope(null);
    }
    panes.show("right");
  }

  async function selectCommit(sha, keyboard) {
    const id = revision;
    if (!working && sha !== currentSha && !review.isTurn()) review.reset();
    if (!keyboard) panes.show("right");
    if (currentSha === sha && cache.has(sha)) return;
    currentSha = sha;
    files.clear("读取变更中…");
    try {
      const data = cache.get(sha) ?? (await invoke("commit", { sha }));
      if (!alive(id) || currentSha !== sha) return;
      if (cache.size >= 15) cache.delete(cache.keys().next().value);
      cache.set(sha, data);
      files.render(data, repo.bySha.get(sha) ?? []);
    } catch (error) {
      if (alive(id) && currentSha === sha) files.clear("读取变更失败：" + error.message);
    }
  }

  function switchSession(next) {
    if (
      session &&
      next?.id === session.id &&
      next.cwd === session.cwd &&
      next.isRemote === session.isRemote
    ) {
      if (session.running && !next.running && !prefs.closed) {
        changes.refresh();
      }
      session = next;
      return;
    }
    session = next;
    root.classList.toggle("gw-remote", !!session?.isRemote);
    if (session?.isRemote) find(".gw-remote-info").append(status);
    else body.before(status);
    if (prefs.closed) {
      review.reset();
      clearTimeout(debounce);
      revision++;
      sync.reset(null);
      repo = null;
      changes.reset(null);
      find(".gw-repo").textContent = find(".gw-head").textContent = "";
      find(".gw-repo").title = find(".gw-head").title = "";
      return;
    }
    inspect(false);
  }

  async function init() {
    Object.assign(prefs, await api.storage.get());
    if (api.signal.aborted) return;
    panes = setupLayout(root, find, action, prefs, save, () => {
      if (!repo) inspect(false);
      else {
        if (!log.count) loadMore();
        changes.refresh();
      }
    });
    review = setupReview(api, root, prefs, save, () => repo, panes, jumpToCommit);
    const preview = mountDiff(find(".gw-preview"), api, prefs, save, jumpToCommit, () => repo);
    changes = localChanges(find, action, invoke, review, notify, preview, prefs);
    files = filePanel(find, action, prefs, save, review.open);
    sync = setupSync(
      api,
      find,
      action,
      () => session,
      inspect,
      notify,
      (kind) => {
        showTab(false);
        query.value = author.value = "";
        setScope(rangeScope(kind));
      },
    );
    setupTurnLinks(api, prefs, (list, file) => {
      review.open(list, file, null, !!prefs.maximizeTurn);
    });
    const menu = find(".gw-options");
    const options = action("tree-options");
    options.popoverTargetElement = menu;
    menu.onbeforetoggle = (event) => {
      if (event.newState !== "open") return;
      const rect = (options.offsetWidth ? options : find(".gw-pages")).getBoundingClientRect();
      menu.style.left = Math.max(4, rect.right - 232) + "px";
      const above = rect.top > innerHeight - rect.bottom;
      menu.style.top = above ? "auto" : rect.bottom + 3 + "px";
      menu.style.bottom = above ? innerHeight - rect.top + 3 + "px" : "auto";
    };
    for (const input of menu.querySelectorAll("input")) {
      input.checked = prefs[input.name] ?? input.defaultChecked;
      input.onchange = () => {
        prefs[input.name] = input.checked;
        save();
        if (input.name === "turnDiff" && session?.isRemote) status.textContent = remoteHint();
        if (!["compact", "showStats"].includes(input.name)) return;
        files.redraw();
        changes.redraw();
        review.redraw();
      };
    }
    log = commitLog(find, selectCommit, loadMore);
    setupMobile(api, root, find, action, log, changes);
    api.track(() => {
      clearTimeout(debounce);
      clearTimeout(saveTimer);
      clearTimeout(hideNotice);
      changes.reset(null);
      preview.dispose();
      tree?.cleanUp();
      files.clear("");
      panes.dispose();
      log.dispose();
    });
    action("refresh").onclick = () => inspect();
    action("changes").onclick = action("wip").onclick = () => showTab(true);
    action("history").onclick = () => showTab(false);
    window.addEventListener(
      "focus",
      () => {
        if (!prefs.closed) changes.onFocus();
      },
      { signal: api.signal },
    );
    action("all").onclick = () => setScope(null);
    action("head").onclick = () => setScope(headScope());
    action("scope").onclick = () => {
      if (selected) setScope(null);
      else {
        if (!find(".gw-refs").offsetWidth) action("left").click();
        filter.focus();
      }
    };
    action("collapse").onclick = () => tree.setExpandedPaths([]);
    action("star").onclick = () => {
      const key = refPath(selected);
      const pins = new Set(favorites());
      if (pins.has(key)) pins.delete(key);
      else pins.add(key);
      prefs.pins ??= {};
      prefs.pins[repo.root] = [...pins];
      const folders = ("收藏/" + key).split("/");
      const open = new Set(tree.getExpandedPaths());
      for (let i = 1; i < folders.length; i++) open.add(folders.slice(0, i).join("/") + "/");
      expanded = [...open];
      prefs.tree = { root: repo.root, paths: expanded };
      save();
      renderTree();
      updateScope();
    };
    filter.oninput = () => tree.setSearch(filter.value.trim() || null);
    query.oninput = author.oninput = () => {
      clearTimeout(debounce);
      more = false;
      debounce = setTimeout(startLog, 260);
    };
    root.addEventListener("pointerover", (event) => {
      const row = event.composedPath().find((item) => item.dataset?.gwTitle);
      if (row) row.title = row.dataset.gwTitle;
    });
    root.addEventListener("click", async (e) => {
      const btn = e.target.closest("button");
      if (!btn) return;
        if (btn.dataset.parent) return jumpToCommit(btn.dataset.parent);
      if (!["path", "sha"].includes(btn.dataset.act)) return;
      try {
        await navigator.clipboard.writeText(btn.dataset.act === "path" ? files.path() : currentSha);
        btn.querySelector("svg").outerHTML = icon("Check", 14);
        setTimeout(() => {
          btn.querySelector("svg").outerHTML = icon("Copy", 14);
        }, 1100);
      } catch (error) {
        btn.title = "复制失败：" + error.message;
      }
    });
    api.track(api.session.onChange(switchSession));
    switchSession(api.session.getActive());
  }
  init().catch((error) => {
    if (!api.signal.aborted) showStatus("工作台初始化失败：" + error.message);
  });
}
