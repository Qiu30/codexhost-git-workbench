import Split from "split-grid";
import { icon, setTip } from "./ui.mjs";

export function setupLayout(root, find, action, prefs, save, saveViewport, getRepo, onToggle) {
  const body = find(".gw-body");
  const side = find(".gw-side");
  const local = find(".gw-local");
  const localList = find(".gw-local-list");
  const divider = find(".gw-local-grip");
  const commitDivider = find(".gw-commit-grip");
  const commitPane = find(".gw-commit");
  const grip = find(".gw-grip");
  let overlay,
    maximized = false;
  const clamp = (n, min, max) => Math.max(min, Math.min(n, max));
  function resizeCommit() {
    const total = localList.clientHeight;
    if (!total) return;
    const minCommit = 122;
    const maxCommit = Math.max(minCommit, total - 101);
    const height = Math.round(clamp(prefs.commitHeight ?? 158, minCommit, maxCommit));
    localList.style.gridTemplateRows = "1fr 5px " + height + "px";
    commitDivider.setAttribute("aria-valuemin", String(minCommit));
    commitDivider.setAttribute("aria-valuemax", String(maxCommit));
    commitDivider.setAttribute("aria-valuenow", String(height));
  }
  function resizeLocal(width) {
    const max = width - 307;
    const left = Math.round(clamp(prefs.localWidth ?? Math.min(440, width * 0.34), 245, max));
    local.style.gridTemplateColumns = !root.classList.contains("gw-mobile") ? left + "px 7px 1fr" : "";
    divider.setAttribute("aria-valuemin", "245");
    divider.setAttribute("aria-valuemax", String(max));
    divider.setAttribute("aria-valuenow", String(left));
  }
  const setButton = (id, glyph, label) => {
    const b = action(id);
    b.innerHTML = icon(glyph);
    b.title = label;
    b.setAttribute("aria-label", label);
  };
  function resize() {
    const width = root.clientWidth;
    root.classList.toggle("gw-mobile", width < 600);
    root.classList.toggle("gw-compact", width < 600 && (width < 356 || root.clientHeight <= 280));
    const available = body.clientWidth || local.clientWidth;
    resizeLocal(available);
    resizeCommit();
    const narrow = width < 760;
    const left = width >= 970 ? !prefs.hideLeft : overlay === "left";
    const right = !narrow ? !prefs.hideRight : overlay === "right";
    root.classList.toggle("gw-hide-left", !left);
    root.classList.toggle("gw-hide-right", !right);
    action("left").setAttribute("aria-pressed", String(left));
    action("right").setAttribute("aria-pressed", String(right));
    const toggle = action("rail-left");
    toggle.innerHTML = icon(left ? "ChevronLeft" : "ChevronRight", 16);
    toggle.setAttribute("aria-expanded", String(left));
    setTip(toggle, left ? "收起分支列表" : "展开分支列表");
    updateBranchTools();
    const l = left && width >= 970 ? clamp(prefs.left ?? 244, 156, available * 0.3) : 0;
    const maxRight = Math.min(available * 0.39, available - l - 350);
    const r = right && !narrow ? clamp(prefs.right ?? 332, 245, maxRight) : 0;
    body.style.gridTemplateColumns = [
      l + "px",
      l ? "5px" : "0px",
      "1fr",
      r ? "5px" : "0px",
      r + "px",
    ].join(" ");
    side.style.gridTemplateRows =
      clamp(((prefs.top ?? 56) / 100) * body.clientHeight, 77, body.clientHeight - 68) + "px 5px 1fr";
  }
  function updateBranchTools() {
    const searching = !!find(".gw-refs input").value.trim();
    const disabled = root.classList.contains("gw-hide-left") || !getRepo()?.refs.length || searching;
    action("expand-branches").disabled = action("collapse-branches").disabled = disabled;
    action("collapse").disabled = !getRepo()?.refs.length || searching;
  }
  function render() {
    root.style.height = prefs.height + "px";
    root.classList.toggle("gw-closed", !!prefs.closed);
    root.classList.toggle("gw-max", maximized);
    action("fold").setAttribute("aria-expanded", String(!prefs.closed));
    setButton(
      "fold",
      prefs.closed ? "ChevronsUp" : "ChevronsDown",
      prefs.closed ? "展开工作台 (Ctrl+Alt+J)" : "收起工作台 (Ctrl+Alt+J)",
    );
    setButton("maximize", maximized ? "Minimize2" : "Maximize2", maximized ? "还原" : "最大化");
    resize();
  }
  const columns = Split({
    columnGutters: [
      { track: 1, element: find(".gw-first") },
      { track: 3, element: find(".gw-last") },
    ],
    columnMinSizes: { 0: 156, 2: 340, 4: 245 },
    onDragEnd: () => {
      if (find(".gw-refs").offsetWidth && root.clientWidth >= 970)
        prefs.left = find(".gw-refs").offsetWidth;
      if (side.offsetWidth) prefs.right = side.offsetWidth;
      resize();
      save();
    },
  });
  const localColumns = Split({
    columnGutters: [{ track: 1, element: divider }],
    columnMinSizes: { 0: 245, 2: 300 },
    onDragEnd() {
      prefs.localWidth = find(".gw-local-list").offsetWidth;
      resizeLocal(local.clientWidth);
      save();
    },
  });
  divider.onkeydown = (event) => {
    if (!["ArrowLeft", "ArrowRight"].includes(event.key)) return;
    event.preventDefault();
    const offset = event.key === "ArrowLeft" ? -20 : 20;
    prefs.localWidth = clamp(find(".gw-local-list").offsetWidth + offset, 245, local.clientWidth - 307);
    resizeLocal(local.clientWidth);
    save();
  };
  const commitVertical = Split({
    rowGutters: [{ track: 1, element: commitDivider }],
    rowMinSizes: { 0: 96, 2: 122 },
    onDragEnd() {
      prefs.commitHeight = commitPane.offsetHeight;
      resizeCommit();
      save();
    },
  });
  commitDivider.onkeydown = (event) => {
    if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
    event.preventDefault();
    const offset = event.key === "ArrowUp" ? 20 : -20;
    const maxCommit = Math.max(122, localList.clientHeight - 101);
    prefs.commitHeight = clamp(commitPane.offsetHeight + offset, 122, maxCommit);
    resizeCommit();
    save();
  };
  const vertical = Split({
    rowGutters: [{ track: 1, element: find(".gw-horizontal") }],
    rowMinSizes: { 0: 80, 2: 64 },
    onDragEnd: () => {
      prefs.top = clamp((100 * find(".gw-files").offsetHeight) / side.clientHeight, 25, 78);
      resize();
      save();
    },
  });
  grip.onpointerdown = (e) => {
    if (e.button !== 0 || grip.onpointermove) return;
    grip.setPointerCapture(e.pointerId);
    const downAt = performance.now();
    const origin = root.offsetHeight + e.clientY;
    let moved = false;
    const apply = (clientY) => {
      const raw = origin - clientY;
      const fold = raw < 120;
      grip.classList.toggle("gw-will-fold", fold);
      const height = clamp(raw, 190, innerHeight * 0.8);
      root.style.height = height + "px";
      return { fold, height };
    };
    grip.onpointermove = (event) => {
      if (event.pointerId !== e.pointerId || (!moved && event.clientY === e.clientY)) return;
      moved = true;
      apply(event.clientY);
    };
    function finish(event) {
      if (event.pointerId !== e.pointerId) return;
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = null;
      grip.classList.remove("gw-will-fold");
      if (!moved && (event.type !== "pointerup" || event.clientY === e.clientY)) return;
      if (event.type !== "pointerup") {
        root.style.height = prefs.height + "px";
        return;
      }
      const { fold, height } = apply(event.clientY);
      grip.classList.remove("gw-will-fold");
      const flick = root.matches(".gw-mobile:not(.gw-reviewing)") &&
        event.clientY - e.clientY >= 56 && performance.now() - downAt <= 320;
      if (fold || flick) setClosed(true);
      else {
        prefs.height = height;
        saveViewport("height");
      }
    }
    grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = finish;
  };
  function setClosed(closed) {
    prefs.closed = closed;
    maximized = false;
    overlay = null;
    render();
    saveViewport("closed");
    onToggle(prefs.closed);
  }
  const toggle = () => setClosed(!prefs.closed);
  action("fold").onclick = toggle;
  function onKeyDown(event) {
    if (
      event.defaultPrevented || event.isComposing || !event.ctrlKey || !event.altKey ||
      event.shiftKey || event.metaKey || event.code !== "KeyJ"
    ) return;
    event.preventDefault();
    if (!event.repeat) toggle();
  }
  window.addEventListener("keydown", onKeyDown);
  function setMaximized(value) {
    maximized = value;
    render();
  }
  action("maximize").onclick = () => setMaximized(!maximized);
  for (const id of ["left", "right"])
    action(id).onclick = () => {
      if (root.clientWidth < (id === "left" ? 970 : 760)) overlay = overlay === id ? null : id;
      else {
        const key = id === "left" ? "hideLeft" : "hideRight";
        prefs[key] = !prefs[key];
        save();
      }
      resize();
    };
  action("rail-left").onclick = action("left").onclick;
  const observer = new ResizeObserver(() => {
    if (root.clientWidth >= (overlay === "left" ? 970 : 760)) overlay = null;
    resize();
  });
  observer.observe(root);
  observer.observe(body);
  observer.observe(localList);
  render();
  return {
    get maximized() {
      return maximized;
    },
    updateBranchTools,
    setMaximized,
    setClosed,
    show(target) {
      overlay = target === "right" && root.clientWidth >= 600 && root.clientWidth < 760 ? target : null;
      if (target === "right" && prefs.hideRight && root.clientWidth >= 760) {
        prefs.hideRight = false;
        save();
      }
      resize();
    },
    dispose() {
      grip.onpointermove = grip.onpointerup = grip.onpointercancel = grip.onlostpointercapture = null;
      grip.classList.remove("gw-will-fold");
      window.removeEventListener("keydown", onKeyDown);
      observer.disconnect();
      columns.destroy();
      localColumns.destroy();
      commitVertical.destroy();
      vertical.destroy();
    },
  };
}
