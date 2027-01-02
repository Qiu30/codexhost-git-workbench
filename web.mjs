import { layout, icon, escape, setTip } from "./ui.mjs";
import { setupLayout } from "./layout.mjs";
import { setupMobile } from "./mobile.mjs";
import { branchTree, filePanel, refPath } from "./trees.mjs";
import { commitLog } from "./log.mjs";
import { localChanges } from "./changes.mjs";
import { mountDiff } from "./diff.mjs";
import { setupReview } from "./review.mjs";
import { setupSync } from "./actions.mjs";
import { setupTurnLinks } from "./turns.mjs";
import { setupContext } from "./context.mjs";

const AUTO_FETCH_MS = 20 * 60 * 1000;

function setupTooltips(root, signal) {
  const tip = root.querySelector(".gw-tip");
  const desktop = matchMedia("(hover: hover) and (pointer: fine)");
  const observer = new MutationObserver(([change]) => position(change.target));
  function hide() {
    observer.disconnect();
    tip.hidePopover();
  }
  function position(button) {
    tip.textContent = button.dataset.tip;
    tip.showPopover();
    const rect = button.getBoundingClientRect();
    const { width, height } = tip.getBoundingClientRect();
    const right = button.dataset.tipSide === "right";
    const x = right ? rect.right + 8 : rect.left + (rect.width - width) / 2;
    const y = right ? rect.top + (rect.height - height) / 2
      : rect.bottom + height + 12 > innerHeight ? rect.top - height - 6 : rect.bottom + 6;
    tip.style.left = Math.max(6, Math.min(x, innerWidth - width - 6)) + "px";
    tip.style.top = Math.max(6, Math.min(y, innerHeight - height - 6)) + "px";
  }
  for (const button of root.querySelectorAll("[data-tip]")) {
    const show = (event) => {
      if (!desktop.matches || event.pointerType === "touch" ||
          (event.type === "focusin" && !button.matches(":focus-visible"))) return;
      observer.disconnect();
      observer.observe(button, { attributeFilter: ["data-tip"] });
      position(button);
    };
    button.onpointerenter = show;
    button.addEventListener("focusin", show);
    button.onpointerleave = hide;
    button.addEventListener("focusout", hide);
  }
  root.addEventListener("pointerdown", hide, true);
  root.addEventListener("scroll", hide, true);
  window.addEventListener("scroll", hide, { capture: true, signal });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") hide();
  }, { signal });
  for (const dialog of root.querySelectorAll("dialog")) dialog.addEventListener("beforetoggle", hide);
}

export function activate(api) {
  const bottom = document.querySelector("[data-shell-bottom]");
  if (!bottom) throw new Error("当前 Web 布局没有底部区域");
  const { container: root } = api.dom.mount(bottom);
  root.className = "git-wb gw-closed";
  root.innerHTML = layout();
  setupTooltips(root, api.signal);
  const find = (selector) => root.querySelector(selector);
  const action = (id) => find('[data-act="' + id + '"]');
  const status = find(".gw-status");
  const workspace = find(".gw-workspace");
  const body = find(".gw-body");
  const main = find(".gw-main");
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
    sessionEpoch = 0,
    more = false,
    loading = false,
    workspaceKey = "",
    debounce,
    saveTimer;
  let fetchTimer, focusTimer, pendingMerge, refreshing = false, queued = false;
  const lastAutoFetch = new Map();
  const cache = new Map();
  const alive = (id) => revision === id && !api.signal.aborted;
  const invoke = (method, params) =>
    api.backend.invoke(method, { cwd: repo?.root ?? session?.cwd, ...params });
  const isForeground = () =>
    !api.signal.aborted &&
    !prefs.closed &&
    document.visibilityState === "visible" &&
    !!session?.cwd &&
    !session.isRemote;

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
    main.hidden = !!text;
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
      const { closed, height, ...settings } = prefs;
      api.storage.set(settings).catch((error) => {
        if (!api.signal.aborted) console.error("[git-workbench] 保存布局失败", error);
      });
    }, 180);
  }
  function favorites() {
    return prefs.pins?.[repo.root] ?? [];
  }
  function buildBySha(target) {
    target.bySha = new Map();
    for (const ref of target.refs) {
      if (!target.bySha.has(ref.sha)) target.bySha.set(ref.sha, []);
      const labels = target.bySha.get(ref.sha);
      if (ref.kind === "heads" && ref.name === target.branch) labels.unshift(ref);
      else labels.push(ref);
    }
  }
  const treeKey = (target) =>
    [
      target.branch,
      target.head,
      target.upstream?.name ?? "",
      target.upstream?.ahead ?? "",
      target.upstream?.behind ?? "",
      ...target.refs.map((r) => `${r.kind}\0${r.name}\0${r.sha}\0${r.worktree ?? ""}`),
    ].join("\n");
  function updateDeleteBranch() {
    const btn = action("delete-branch");
    const busy = !!sync?.isBusy();
    const isLocal = selected?.kind === "heads";
    const isCurrent = isLocal && selected.name === repo?.branch;
    const inWorktree = isLocal && !!selected.worktree;
    btn.disabled = busy || !repo || !isLocal || isCurrent || inWorktree;
    setTip(
      btn,
      busy ? "正在执行 Git 操作"
        : !repo || !isLocal ? "删除本地分支 · 请先在左侧分支树选中本地分支"
        : isCurrent ? "无法删除当前检出的分支 · " + selected.name
        : inWorktree ? "无法删除：分支正在其他工作树中使用 · " + selected.name
        : "删除本地分支 · " + selected.name,
    );
  }
  function updateScope() {
    const head = selected?.kind === "head";
    action("head").setAttribute("aria-pressed", String(head));
    action("head").disabled = !repo.head;
    const locate = action("locate-head");
    locate.disabled = !repo.head && !selected?.sha;
    setTip(locate, locate.disabled ? "暂无可定位的提交" : selected && !head && !selected.exclude
      ? "定位到所选分支最新提交 · " + selected.name : "定位到 HEAD 最新提交");
    updateDeleteBranch();
    panes.updateBranchTools();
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
    const viewport = host
      .querySelector("file-tree-container")
      ?.shadowRoot?.querySelector("[data-file-tree-virtualized-scroll]");
    const scrollTop = viewport?.scrollTop ?? 0;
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
    if (scrollTop) {
      const nextViewport = host
        .querySelector("file-tree-container")
        ?.shadowRoot?.querySelector("[data-file-tree-virtualized-scroll]");
      if (nextViewport) nextViewport.scrollTop = scrollTop;
    }
  }
  function setScope(ref, rebuild = true) {
    selected = ref;
    panes.show("log");
    if (rebuild) renderTree();
    updateScope();
    startLog();
  }
  function headScope(target = repo) {
    return { kind: "head", name: "HEAD", sha: target.head };
  }
  function rangeScope(kind, target = repo) {
    if (!target.upstream?.sha) return null;
    const ahead = kind === "ahead";
    return {
      kind,
      name: ahead ? "待推送" : "待拉取",
      sha: ahead ? target.head : target.upstream.sha,
      exclude: ahead ? target.upstream.sha : target.head,
    };
  }
  function resolveScope(current, target) {
    if (!current) return null;
    if (current.exclude) return rangeScope(current.kind, target);
    if (current.kind === "head") return target.head ? headScope(target) : null;
    return target.refs.find((ref) => ref.kind === current.kind && ref.name === current.name) ??
      (target.head ? headScope(target) : null);
  }

  function clearTimers() {
    clearTimeout(fetchTimer);
    clearTimeout(focusTimer);
    fetchTimer = focusTimer = null;
  }

  function syncTimers() {
    clearTimeout(fetchTimer);
    if (!isForeground()) return;
    if (prefs.autoFetch && repo?.remotes?.length) {
      if (!lastAutoFetch.has(repo.root)) lastAutoFetch.set(repo.root, Date.now());
      const elapsed = Date.now() - lastAutoFetch.get(repo.root);
      const wait = elapsed >= AUTO_FETCH_MS ? 30000 : AUTO_FETCH_MS - elapsed;
      fetchTimer = setTimeout(runAutoFetch, wait);
    }
  }

  async function runAutoFetch() {
    fetchTimer = null;
    if (!isForeground() || !prefs.autoFetch || !repo?.remotes?.length) return;
    if (!session.running && !refreshing && !loading && !repo.inProgress)
      await sync.runSilentFetch();
    syncTimers();
  }

  function updateHeader() {
    const head = repo.branch || (repo.head ? "HEAD · " + repo.head.slice(0, 9) : "尚未提交");
    find(".gw-repo").textContent = repo.name;
    find(".gw-repo").title = repo.root;
    find(".gw-head").textContent = find(".gw-head").title = head;
    if (pendingMerge) checkMerge(pendingMerge);
  }

  async function checkMerge(pending) {
    if (repo.root !== pending.root || repo.branch !== pending.branch) {
      pendingMerge = null;
      return;
    }
    const head = repo.head;
    if (repo.inProgress || !head || head === pending.prevHead) return;
    try {
      const included = await invoke("mergeIncluded", { head, source: pending.source, prevHead: pending.prevHead });
      if (pendingMerge !== pending || repo?.head !== head || repo.inProgress || api.signal.aborted) return;
      if (included) {
        pendingMerge = null;
        notify("合并已完成 · " + head.slice(0, 9));
      }
    } catch (error) {
      console.warn("[git-workbench] 核实合并提交失败", head, error);
    }
  }

  async function silentCheck() {
    if (!isForeground()) return;
    if (refreshing || sync.isBusy() || sync.isDialogOpen()) {
      queued = true;
      return;
    }
    queued = false;
    if (!repo) return inspect(false);
    refreshing = true;
    const epoch = sessionEpoch;
    const stale = () => {
      if (epoch !== sessionEpoch || !isForeground()) return true;
      if (sync.isBusy() || sync.isDialogOpen()) queued = true;
      return queued;
    };
    try {
      const countChanges = local.hidden;
      const snap = await invoke("refresh", {
        cwd: session.cwd,
        refsSig: repo.refsSig,
        countChanges,
      });
      if (stale()) return;
      if (!snap || snap.root !== repo.root) return inspect(false);
      if (!snap.unchanged && snap.repo) {
        const next = snap.repo;
        const id = revision;
        const scope = resolveScope(selected, next);
        const q = query.value.trim();
        const a = author.value.trim();
        const count = log.count;
        const hist = await invoke("history", {
          head: next.head,
          tip: scope?.sha ?? "",
          exclude: scope?.exclude ?? "",
          query: q,
          author: a,
          skip: 0,
          limit: Math.min(Math.max(100, count), 1000),
        });
        if (stale()) return;
        if (!alive(id) || q !== query.value.trim() || a !== author.value.trim() || count !== log.count) {
          queued = true;
          return;
        }
        revision++;
        loading = false;
        const prevTree = treeKey(repo);
        repo = next;
        selected = scope;
        buildBySha(repo);
        updateHeader();
        sync.updateRepo(repo);
        changes.updateRepo(repo);
        if (treeKey(repo) !== prevTree) renderTree();
        updateScope();
        more = hist.more;
        const sha = log.replace(repo, hist.commits, updateFiltered());
        showLogCount();
        if (!sha) {
          currentSha = null;
          files.clear("没有匹配的提交");
        } else if (sha === currentSha) files.updateRefs(repo.bySha.get(sha) ?? []);
        else selectCommit(sha, true);
      }
      if (countChanges && local.hidden && typeof snap.changeCount === "number") {
        changes.setCount(snap.changeCount);
      } else {
        await changes.refresh(true);
      }
    } catch (error) {
      if (!stale()) console.warn("[git-workbench] 刷新失败", error);
    } finally {
      refreshing = false;
      syncTimers();
      if (queued) silentCheck();
    }
  }

  async function inspect(keep = true) {
    review.reset();
    clearTimeout(debounce);
    debounce = null;
    clearTimers();
    sessionEpoch++;
    queued = false;
    const id = ++revision;
    more = false;
    const prior = repo;
    sync.reset(null);
    repo = null;
    panes.updateBranchTools();
    updateDeleteBranch();
    action("locate-head").disabled = true;
    changes.reset(null);
    currentSha = null;
    cache.clear();
    tree?.cleanUp();
    tree = null;
    files.clear("");
    find(".gw-repo").textContent = find(".gw-head").textContent = "";
    find(".gw-repo").title = find(".gw-head").title = "";
    const group = session?.kind === "group";
    const canRetry = group && session.roomId && !session.loading;
    action("refresh").disabled = action("rail-refresh").disabled =
      !!session?.isRemote || (!session?.cwd && !canRetry);
    if (!session?.cwd || session.isRemote) {
      if (group && session.isRemote) showStatus("远程群聊暂不支持本地 Git 浏览");
      else if (group && session.loading) showStatus("正在读取群聊工作区…", true);
      else if (group) showStatus(session.error || "当前群聊没有可用的本地工作目录");
      else showStatus(session?.isRemote ? remoteHint() : "打开本地项目会话以查看 Git 历史");
      return;
    }
    showStatus("正在读取仓库…", true);
    try {
      const next = await invoke("repository", { force: true });
      if (!alive(id)) return;
      if (!next) {
        pendingMerge = null;
        showStatus("当前目录不在 Git 仓库中");
        syncTimers();
        return;
      }
      repo = next;
      updateHeader();
      sync.reset(repo);
      buildBySha(repo);
      if (!keep || prior?.root !== repo.root) {
        selected = repo.head ? headScope(repo) : null;
        filter.value = query.value = author.value = "";
        expanded = prefs.tree?.root === repo.root ? prefs.tree.paths : undefined;
      } else {
        selected = resolveScope(selected, repo);
      }
      showStatus("");
      changes.reset(repo);
      renderTree();
      updateScope();
      startLog();
      syncTimers();
    } catch (error) {
      if (alive(id)) {
        showStatus("读取仓库失败：" + error.message);
        syncTimers();
      }
    }
  }

  function updateFiltered() {
    const filtered = !!(query.value.trim() || author.value.trim());
    find(".gw-history").classList.toggle(
      "gw-filtered",
      filtered || !!selected?.exclude || !!(selected && selected.sha !== repo.head),
    );
    return filtered;
  }
  function showLogCount() {
    log.message(more ? "向下滚动加载更多" : log.count ? "已显示全部提交" : "没有匹配的提交");
  }
  function startLog() {
    clearTimeout(debounce);
    debounce = null;
    revision++;
    currentSha = null;
    const filtered = updateFiltered();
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
      showLogCount();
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
    const epoch = sessionEpoch;
    const rootPath = repo?.root;
    const valid = () =>
      !api.signal.aborted &&
      epoch === sessionEpoch &&
      repo?.root === rootPath &&
      currentSha === sha;
    if (!working && sha !== currentSha && !review.isTurn()) review.reset();
    if (!keyboard) panes.show("right");
    if (currentSha === sha && cache.has(sha)) return;
    currentSha = sha;
    files.clear("读取变更中…");
    try {
      const data = cache.get(sha) ?? (await invoke("commit", { sha }));
      if (!valid()) return;
      if (cache.size >= 15) cache.delete(cache.keys().next().value);
      cache.set(sha, data);
      files.render(data, repo.bySha.get(sha) ?? []);
      if (data.parents.length > 1) {
        try {
          data.remerge ??= await invoke("remerge", { sha });
          if (valid()) files.showMerge(data.remerge);
        } catch (error) {
          if (valid()) files.showMerge({ error: error.message });
        }
      }
    } catch (error) {
      if (valid()) files.clear("读取变更失败：" + error.message);
    }
  }

  function switchSession(next) {
    const group = next?.kind === "group";
    root.classList.toggle("gw-group", group);
    workspace.hidden = !(group && !next.isRemote && next.targets?.length >= 2);
    const nextKey = workspace.hidden
      ? ""
      : next.targets.map(({ key, label }) => key + "\0" + label).join("\n");
    if (nextKey !== workspaceKey) {
      workspaceKey = nextKey;
      const options = workspace.hidden ? [] : next.targets.map(({ key, label }) => new Option(label, key));
      workspace.replaceChildren(...options);
    }
    if (!workspace.hidden) workspace.value = next.selectedKey;
    workspace.title = group ? next.cwd ?? "" : "";
    if (
      session &&
      next?.kind === session.kind &&
      next.id === session.id &&
      next.cwd === session.cwd &&
      next.loading === session.loading &&
      next.error === session.error &&
      next.isRemote === session.isRemote
    ) {
      const finishedTurn = session.running && !next.running;
      session = next;
      if (finishedTurn && !prefs.closed && !session.isRemote) {
        silentCheck();
      }
      return;
    }
    sessionEpoch++;
    clearTimers();
    queued = false;
    if (next?.isRemote || (!next?.loading && session?.cwd && session.cwd !== next?.cwd))
      pendingMerge = null;
    session = next;
    root.classList.toggle("gw-remote", !!session?.isRemote);
    if (session?.isRemote) find(".gw-remote-info").append(status);
    else main.before(status);
    if (prefs.closed) {
      review.reset();
      clearTimeout(debounce);
      debounce = null;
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
    const isMobile = () => (root.clientWidth || innerWidth) < 600;
    const viewportKey = () =>
      isMobile() ? "git-workbench.viewport.mobile" : "git-workbench.viewport";
    function readViewport(key) {
      try {
        const parsed = JSON.parse(localStorage.getItem(key));
        return parsed && typeof parsed === "object" ? parsed : null;
      } catch (error) {
        console.warn("[git-workbench] 读取本地工作台布局失败", error);
        return null;
      }
    }
    const isMobileInit = isMobile();
    const viewport = readViewport(viewportKey());
    const initial = viewport ?? (isMobileInit ? {} : prefs);
    prefs.closed = isMobileInit || (typeof initial.closed === "boolean" ? initial.closed : false);
    prefs.height = Number.isFinite(initial.height) && initial.height >= 190 ? initial.height : 358;
    function saveViewport(field) {
      const mobile = isMobile();
      if (mobile && field === "closed") return;
      const key = viewportKey();
      const stored = readViewport(key) ?? {};
      if (!mobile && (!field || field === "closed")) stored.closed = !!prefs.closed;
      if (!field || field === "height") stored.height = prefs.height;
      try {
        localStorage.setItem(key, JSON.stringify(stored));
      } catch (error) {
        console.warn("[git-workbench] 保存本地工作台布局失败", error);
      }
    }
    if (!isMobileInit && !viewport) saveViewport();
    panes = setupLayout(root, find, action, prefs, save, saveViewport, () => repo, (closed) => {
      context.setClosed(closed);
      if (closed) {
        clearTimers();
        return;
      }
      if (!repo) inspect(false);
      else {
        if (!log.count) loadMore();
        silentCheck();
        syncTimers();
      }
    });
    review = setupReview(api, root, prefs, save, () => repo, panes, jumpToCommit);
    const preview = mountDiff(find(".gw-preview"), api, prefs, save, jumpToCommit, () => repo);
    changes = localChanges(find, action, invoke, review, notify, preview, prefs, save, () => sync, () => session);
    files = filePanel(find, action, prefs, save, review.open);
    sync = setupSync(
      api,
      find,
      action,
      () => session,
      (op, { source, error } = {}) => {
        if (op === "merge")
          pendingMerge = { root: repo.root, branch: repo.branch, prevHead: repo.head, source };
        if (op === "merge-abort" && !error) pendingMerge = null;
        if (op === "fetch" && repo) lastAutoFetch.set(repo.root, Date.now());
        return silentCheck();
      },
      notify,
      (kind) => {
        showTab(false);
        query.value = author.value = "";
        setScope(rangeScope(kind));
      },
      () => {
        if (queued) silentCheck();
      },
      () => {
        changes.syncBusy();
        updateDeleteBranch();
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
        if (input.name === "autoFetch") {
          if (input.checked && repo) lastAutoFetch.set(repo.root, Date.now());
          syncTimers();
          return;
        }
        if (input.name === "turnDiff" && session?.isRemote && session.kind === "session")
          status.textContent = remoteHint();
        if (!["compact", "showStats"].includes(input.name)) return;
        files.redraw();
        changes.redraw();
        review.redraw();
      };
    }
    action("ai-config").onclick = () => {
      if (menu.matches(":popover-open")) menu.hidePopover();
      sync.openAiConfig(prefs, save, () => changes.redraw());
    };
    log = commitLog(find, selectCommit, loadMore);
    setupMobile(api, root, find, action, log, changes);
    find(".gw-scroll").oncontextmenu = (event) => {
      const row = event.target.closest(".gw-row");
      if (!repo || !row || sync.isBusy()) return;
      const commit = log.commitAt(+row.dataset.index);
      if (!commit) return;
      event.preventDefault();
      sync.openCommitMenu(event.clientX, event.clientY, commit, log.setContextSha);
    };
    api.track(() => {
      clearTimeout(debounce);
      debounce = null;
      clearTimeout(saveTimer);
      clearTimeout(hideNotice);
      clearTimers();
      changes.reset(null);
      preview.dispose();
      tree?.cleanUp();
      files.clear("");
      panes.dispose();
      log.dispose();
    });
    action("refresh").onclick = action("rail-refresh").onclick = () =>
      session?.kind === "group" && !session.cwd ? context.refresh() : inspect();
    workspace.onchange = () => context.selectTarget(workspace.value);
    action("changes").onclick = action("wip").onclick = () => showTab(true);
    action("history").onclick = () => showTab(false);
    function scheduleRefresh() {
      clearTimeout(focusTimer);
      if (isForeground()) focusTimer = setTimeout(silentCheck, 120);
    }
    window.addEventListener("focus", scheduleRefresh, { signal: api.signal });
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) clearTimers();
      else {
        scheduleRefresh();
        syncTimers();
      }
    }, { signal: api.signal });
    action("all").onclick = () => setScope(null);
    action("head").onclick = () => setScope(headScope());
    action("scope").onclick = () => {
      if (selected) setScope(null);
      else {
        if (!find(".gw-refs").offsetWidth) action("left").click();
        filter.focus();
      }
    };
    action("delete-branch").onclick = () => sync.openDeleteBranch(selected, repo);
    action("locate-head").onclick = () => {
      const targetSha = selected?.exclude ? repo.head : selected?.sha || repo.head;
      if (!targetSha) return;
      panes.show("log");
      if (!debounce && log.jump(targetSha)) return;
      query.value = author.value = "";
      if (!selected || selected.exclude) setScope(headScope());
      else startLog();
    };
    action("expand-branches").onclick = () => tree.expandAll(true);
    action("collapse-branches").onclick = action("collapse").onclick = () => tree.expandAll(false);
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
    filter.oninput = () => {
      tree?.setSearch(filter.value.trim() || null);
      panes.updateBranchTools();
    };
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
      const size = btn.dataset.act === "sha" ? 12 : 14;
      try {
        await navigator.clipboard.writeText(btn.dataset.act === "path" ? files.path() : currentSha);
        const svg = btn.querySelector("svg");
        if (svg) svg.outerHTML = icon("Check", size);
        setTimeout(() => {
          const cur = btn.isConnected ? btn.querySelector("svg") : null;
          if (cur) cur.outerHTML = icon("Copy", size);
        }, 1100);
      } catch (error) {
        notify("复制失败：" + error.message);
      }
    });
    const context = setupContext(api, {
      closed: !!prefs.closed,
      onChange: switchSession,
      onRoomActivity: silentCheck,
      notify,
    });
  }
  init().catch((error) => {
    if (!api.signal.aborted) {
      root.classList.remove("gw-closed");
      showStatus("工作台初始化失败：" + error.message);
    }
  });
}
