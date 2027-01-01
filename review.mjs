import Split from "split-grid";
import { changeTree, fileKey } from "./changes.mjs";
import { mountDiff } from "./diff.mjs";

export function setupReview(api, root, prefs, save, getRepo, panes, jumpToCommit) {
  const find = (s) => root.querySelector(s);
  const action = (id) => find('.gr-bar [data-act="' + id + '"]');
  const diff = mountDiff(find(".gr-view"), api, prefs, save, jumpToCommit, getRepo, true);
  const main = find(".gr-review");
  const grip = find(".gr-grip");
  const host = find(".gr-tree");
  let tree, files, order, sha, returnFocus, wasMaximized, pendingPreview;
  let history = [],
    cursor = -1,
    drawer = false;
  const isOpen = () => root.classList.contains("gw-reviewing");
  let turn = false,
    restoreFold = false;

  function enter(expand = false) {
    returnFocus = document.activeElement;
    if (returnFocus?.shadowRoot?.activeElement) returnFocus = returnFocus.shadowRoot.activeElement;
    wasMaximized = panes.maximized;
    if (root.classList.contains("gw-mobile")) {
      // Growing the hidden virtual list would clamp its scroll position near the end.
      root.style.setProperty("--gw-underlay", root.clientHeight + "px");
      root.classList.toggle("gw-grow-review", !turn && root.clientHeight < 320);
    }
    root.classList.add("gw-reviewing");
    if (expand && !wasMaximized) panes.setMaximized(true);
    resize();
    find(".gd-review .gd-content").focus({ preventScroll: true });
  }

  function leave() {
    if (!isOpen()) return;
    const restoreFocus = root.contains(document.activeElement);
    root.classList.remove("gw-reviewing", "gw-grow-review");
    root.style.removeProperty("--gw-underlay");
    if (!prefs.closed && panes.maximized !== wasMaximized) panes.setMaximized(wasMaximized);
    if (restoreFocus) returnFocus?.focus({ preventScroll: true });
    returnFocus = null;
    diff.clear();
    if (pendingPreview) {
      queueMicrotask(pendingPreview);
      pendingPreview = null;
    }
  }

  function resize() {
    if (!isOpen() || prefs.closed) return;
    const narrow = main.clientWidth < 600;
    const visible = narrow ? drawer : !prefs.hideReviewTree;
    const max = Math.floor(main.clientWidth * 0.45);
    const width = Math.min(Math.max(prefs.reviewWidth ?? 280, 190), max);
    main.classList.toggle("gr-collapsed", !visible);
    main.style.gridTemplateColumns = visible && !narrow ? width + "px 5px 1fr" : "minmax(0, 1fr)";
    action("tree").setAttribute("aria-pressed", String(visible));
    grip.setAttribute("aria-valuemin", "190");
    grip.setAttribute("aria-valuemax", String(max));
    grip.setAttribute("aria-valuenow", String(width));
  }
  const observer = new ResizeObserver(resize);
  observer.observe(main);
  const split = Split({
    columnGutters: [{ track: 1, element: grip }],
    columnMinSizes: { 0: 190, 2: 380 },
    onDragEnd() {
      prefs.reviewWidth = find(".gr-list").offsetWidth;
      resize();
      save();
    },
  });
  grip.onkeydown = (e) => {
    if (e.altKey || !["ArrowLeft", "ArrowRight"].includes(e.key)) return;
    e.preventDefault();
    prefs.reviewWidth = find(".gr-list").offsetWidth + (e.key === "ArrowLeft" ? -20 : 20);
    resize();
    save();
  };
  action("tree").onclick = () => {
    if (main.clientWidth < 600) drawer = !drawer;
    else {
      prefs.hideReviewTree = !prefs.hideReviewTree;
      save();
    }
    resize();
  };

  function reset() {
    leave();
    tree?.cleanUp();
    host.replaceChildren();
    tree = files = order = sha = undefined;
    turn = false;
    history = [];
    cursor = -1;
    drawer = false;
  }

  function display(index) {
    if (cursor >= 0) history[cursor].state = diff.snapshot();
    cursor = index;
    if (cursor === -1) {
      leave();
      return;
    }
    if (!isOpen()) enter();
    drawer = false;
    resize();
    const { path, state } = history[cursor];
    const number = order.indexOf(path);
    const focused = document.activeElement;
    action("forward").disabled = cursor === history.length - 1;
    action("previous").disabled = number === 0;
    action("next").disabled = number === order.length - 1;
    if (focused?.disabled && find(".gr-bar").contains(focused))
      find(".gd-review .gd-content").focus({ preventScroll: true });
    find(".gr-index").textContent = number + 1 + " / " + order.length;
    tree.reveal(path);
    diff.show(files.get(path), sha, state);
  }
  function visit(path) {
    if (!files.has(path) || history[cursor]?.path === path) return;
    history.splice(cursor + 1, Infinity, { path });
    display(cursor + 1);
  }
  function step(delta) {
    const next = cursor + delta;
    if (next >= -1 && next < history.length) display(next);
  }

  function open(list, file, commit, expand = false) {
    if (!file) return;
    const folded = prefs.closed || (isOpen() && turn && restoreFold);
    if (file.fragments && prefs.closed) panes.setClosed(false);
    reset();
    turn = !!file.fragments;
    restoreFold = turn && folded;
    const repo = getRepo();
    sha = commit?.sha;
    files = new Map(list.map((f) => [fileKey(f), f]));
    const path = fileKey(file);
    const remerge = file.scope === "remerge";
    find(".gr-title").textContent = turn ? "AI 改动" : sha
      ? (remerge ? "合并冲突解决 · " : "提交 ") + sha.slice(0, 9) : "";
    find(".gr-title").classList.toggle("gr-remerge", remerge);
    let context = api.session.getActive()?.isRemote ? "远程工作区 · 本轮对话" : "本轮对话";
    if (!turn) {
      const source = sha
        ? commit.message.split("\n")[0] + " · " + commit.author
        : repo.branch || repo.head?.slice(0, 9) || "尚未提交";
      context = repo.name + "  /  " + source;
    }
    find(".gr-context").textContent = find(".gr-context").title = context;
    find(".gr-heading span").textContent = files.size;
    enter(expand);
    renderTree(path);
    visit(path);
  }
  function renderTree(path) {
    tree?.cleanUp();
    host.replaceChildren();
    tree = changeTree(host, files, prefs, path, visit);
    order = tree.orderedFiles();
  }
  action("back").onclick = () => step(-1);
  action("forward").onclick = () => step(1);
  action("previous").onclick = () => visit(order[order.indexOf(history[cursor].path) - 1]);
  action("next").onclick = () => visit(order[order.indexOf(history[cursor].path) + 1]);
  function close() {
    const fold = turn && restoreFold;
    reset();
    if (fold) panes.setClosed(true);
  }
  action("close").onclick = close;

  // The shell checks defaultPrevented on mouseup. Claim both halves, but step only on release.
  function sideButton(event) {
    if (event.button !== 3 && event.button !== 4) return;
    if (prefs.closed || (!isOpen() && (event.button !== 4 || !history.length))) return;
    event.preventDefault();
    if (event.type === "mouseup") step(event.button === 3 ? -1 : 1);
  }
  const options = { capture: true, signal: api.signal };
  root.addEventListener("mousedown", sideButton, options);
  root.addEventListener("mouseup", sideButton, options);
  window.addEventListener(
    "keydown",
    (event) => {
      if (prefs.closed || event.ctrlKey || event.metaKey || !event.composedPath().includes(root))
        return;
      const arrow =
        event.altKey && !event.shiftKey && ["ArrowLeft", "ArrowRight"].includes(event.key);
      if (!isOpen() && !(arrow && event.key === "ArrowRight" && history.length)) return;
      if (!arrow && (event.altKey || !["Escape", "F7"].includes(event.key))) return;
      if (event.key === "Escape" && find(".gw-options").matches(":popover-open")) return;
      event.preventDefault();
      event.stopPropagation();
      if (arrow) step(event.key === "ArrowLeft" ? -1 : 1);
      else if (event.key === "Escape") close();
      else diff.jump(event.shiftKey ? -1 : 1);
    },
    options,
  );
  api.track(() => {
    observer.disconnect();
    split.destroy();
    reset();
    diff.dispose();
  });
  return {
    open,
    whenUncovered(show) {
      if (isOpen()) pendingPreview = show;
      else show();
    },
    isTurn: () => turn,
    reset,
    redraw() {
      if (!tree) return;
      const path = history[Math.max(0, cursor)].path;
      renderTree(path);
      tree.reveal(path);
      if (isOpen()) find(".gr-index").textContent = order.indexOf(path) + 1 + " / " + order.length;
    },
    refreshLocal() {
      if (isOpen() && !sha && !turn)
        diff.show(files.get(history[cursor].path), null, diff.snapshot());
    },
  };
}
