export function setupMobile(api, root, find, action, log, changes) {
  const menu = document.createElement("select");
  menu.className = "gw-pages";
  menu.setAttribute("aria-label", "切换工作台视图");
  for (const [id, label] of [
    ["history", "提交历史"], ["changes", "本地变更"], ["left", "分支树"],
    ["refresh", "刷新仓库"], ["tree-options", "工作台设置"],
  ]) menu.add(new Option(label, id));
  menu.onchange = () => {
    const leftOpen = action("left").getAttribute("aria-pressed") === "true";
    if (menu.value === "left") {
      action("history").click();
      if (leftOpen) return syncMenu();
    } else if (leftOpen && ["history", "changes"].includes(menu.value)) action("left").click();
    action(menu.value).click();
    syncMenu();
  };
  action("history").before(menu);
  function syncMenu() {
    menu.value = root.classList.contains("gw-working") ? "changes" :
      action("left").getAttribute("aria-pressed") === "true" ? "left" : "history";
    menu.disabled = action("history").disabled;
  }
  let mobile = false;
  let gestures;
  function syncLayout() {
    syncMenu();
    const next = root.classList.contains("gw-mobile");
    if (mobile === next) return;
    mobile = next;
    log.setMobile(mobile);
    changes.setMobile(mobile);
    gestures?.abort();
    if (mobile) {
      gestures = new AbortController();
      const content = find(".gd-review .gd-content");
      bindPullDown(find(".gr-review"), gestures.signal, {
        targets: [find(".gd-review .gd-name"), content],
        label: "关闭",
        canStart: (e) => e.currentTarget !== content || content.scrollTop <= 0,
        dismiss: () => action("close").click(),
      });
      const canFold = () => !root.matches(".gw-closed, .gw-reviewing");
      bindPullDown(root, gestures.signal, {
        targets: [find(".gw-bar")],
        label: "收起",
        maxPull: 88,
        canStart: (e) => canFold() && !e.target.closest("select, input"),
        dismiss: () => {
          if (canFold()) action("fold").click();
        },
      });
    }
  }
  const observer = new MutationObserver(syncLayout);
  observer.observe(root, { attributes: true, attributeFilter: ["class"] });
  observer.observe(action("history"), { attributes: true, attributeFilter: ["disabled"] });
  syncLayout();
  api.track(() => {
    observer.disconnect();
    gestures?.abort();
  });
}

function bindPullDown(panel, signal, { targets, label, canStart, dismiss, maxPull = Infinity }) {
  let start, dragging = false;
  function cancel() {
    start = null;
    dragging = false;
    panel.style.translate = "";
    delete panel.dataset.pull;
  }
  const options = { signal };
  signal.addEventListener("abort", cancel, { once: true });
  for (const target of targets) {
    target.addEventListener("touchstart", (e) => {
      cancel();
      if (e.touches.length === 1 && canStart(e)) start = e.touches[0];
    }, { ...options, passive: true });
    target.addEventListener("touchmove", (e) => {
      if (!start) return;
      const dy = e.touches[0].clientY - start.clientY;
      const dx = Math.abs(e.touches[0].clientX - start.clientX);
      if (!dragging && Math.max(dx, Math.abs(dy)) < 6) return;
      if (!e.cancelable || e.touches.length !== 1 || (!dragging && dy <= dx * 1.5)) return cancel();
      e.preventDefault();
      dragging = true;
      panel.style.translate = "0 " + Math.min(maxPull, Math.max(0, dy)) + "px";
      panel.dataset.pull = (dy >= 56 ? "松手" : "下拉") + label;
    }, { ...options, passive: false });
    target.addEventListener("touchcancel", cancel, options);
    target.addEventListener("touchend", (e) => {
      const reached = dragging && !e.touches.length && e.changedTouches[0].clientY - start.clientY >= 56;
      cancel();
      if (reached) dismiss();
    }, options);
  }
}
