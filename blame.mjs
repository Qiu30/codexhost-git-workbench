import { date } from "./ui.mjs";

// Reuse the sticky line-number cells so wrapped lines, spacers and folded hunks stay aligned.
export const blameCSS = `
  [data-column-number][data-gb] {
    padding-left: calc(var(--gb-width) + 1ch);
  }
  [data-gb-date]::before, [data-gb-date]::after { cursor: pointer; }
  [data-gb]::before, [data-gb]::after {
    position: absolute;
    top: 0;
    font: 11px/var(--diffs-line-height) system-ui, sans-serif;
    color: var(--gd-muted);
    white-space: nowrap;
    text-overflow: ellipsis;
    overflow: hidden;
  }
  [data-gb]::before {
    content: attr(data-gb);
    left: 6px;
    width: calc(var(--gb-width) - var(--gb-date) - 10px);
    text-align: left;
  }
  [data-gb]::after {
    content: attr(data-gb-date);
    left: calc(var(--gb-width) - var(--gb-date));
    width: var(--gb-date);
    font-variant-numeric: tabular-nums;
    text-align: left;
  }
  [data-gb]:not([data-gb-date])::before, [data-gb-date]:hover::before, [data-gb-date]:hover::after {
    color: var(--gd-brand);
  }
  [data-gb-date]:hover::before {
    text-decoration: underline;
    text-underline-offset: 2px;
  }`;

const sides = ["before", "after"];

export function setupBlame(root, api, layout, jumpToCommit) {
  const toggle = root.querySelector('[data-act="blame"]');
  const content = root.querySelector(".gd-content");
  const tip = root.querySelector(".gb-tip");
  const title = toggle.title;
  let source, active, frame;

  function disable() {
    if (!active) return;
    active.listeners?.abort();
    active = null;
    cancelAnimationFrame(frame);
    frame = null;
    tip.hidePopover();
    toggle.setAttribute("aria-pressed", "false");
    toggle.removeAttribute("aria-busy");
    for (const cell of content.firstElementChild?.shadowRoot?.querySelectorAll("[data-gb]") ?? []) {
      delete cell.dataset.gb;
      delete cell.dataset.gbDate;
    }
  }

  function schedule() {
    if (!active || frame) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      if (active && !active.pending) annotate(active);
    });
  }

  async function annotate(state) {
    const dom = content.firstElementChild?.shadowRoot;
    if (!dom) return;
    if (dom !== state.dom) {
      state.listeners?.abort();
      state.dom = dom;
      state.listeners = new AbortController();
      const { signal } = state.listeners;
      dom.addEventListener("pointerover", hover, { signal });
      dom.addEventListener("click", select, { signal });
    }
    const lines = { before: [], after: [] };
    for (const side of sides) {
      const column = dom.querySelector(side === "before" ? "[data-deletions]" : "[data-additions]");
      if (!column) continue;
      for (const cell of column.querySelectorAll("[data-column-number]")) {
        const n = Number(cell.dataset.columnNumber);
        if (!n) continue;
        if (cell.dataset.gb !== undefined) continue;
        const sha = state[side][n];
        if (sha === undefined) {
          const last = lines[side].at(-1);
          if (last && last[1] === n - 1) last[1] = n;
          else lines[side].push([n, n]);
          continue;
        }
        const commit = state.commits[sha];
        cell.dataset.gb = commit ? commit.author : "未提交";
        if (commit) cell.dataset.gbDate = commit.day;
        else delete cell.dataset.gbDate;
      }
    }
    if (!lines.before.length && !lines.after.length) return;
    state.pending = true;
    toggle.setAttribute("aria-busy", "true");
    try {
      const result = await api.backend.invoke("blame", { ...source, lines });
      if (state !== active || api.signal.aborted) return;
      if (result.notice) throw new Error(result.notice);
      for (const [sha, commit] of Object.entries(result.commits)) {
        commit.day = date(commit.time, true).slice(5, 10);
        state.commits[sha] = commit;
      }
      for (const side of sides) {
        for (const [start, count, sha] of result[side]) {
          for (let i = start; i < start + count; i++) state[side][i] = sha;
        }
        if (lines[side].some(([, end]) => state[side][end] === undefined))
          throw new Error("文件内容已改变，请刷新差异");
      }
      state.pending = false;
      toggle.removeAttribute("aria-busy");
      schedule();
    } catch (error) {
      if (state !== active || api.signal.aborted) return;
      disable();
      layout();
      toggle.title = "读取 Blame 失败，点击重试 · " + error.message;
      toggle.classList.add("gb-failed");
    }
  }

  function enable() {
    toggle.title = title;
    toggle.classList.remove("gb-failed");
    active = { before: [], after: [], commits: {} };
    toggle.setAttribute("aria-pressed", "true");
    schedule();
  }
  toggle.onclick = () => {
    if (active) disable();
    else enable();
    layout();
  };

  function commitAt(cell) {
    const side = cell.closest("[data-deletions]") ? "before" : "after";
    return active[side][cell.dataset.columnNumber];
  }
  function select(event) {
    const cell = event.target;
    if (!cell.matches("[data-gb-date]") || event.defaultPrevented || event.button !== 0) return;
    const sha = commitAt(cell);
    tip.hidePopover();
    jumpToCommit(sha);
  }
  function hover(event) {
    const cell = event.target.closest("[data-gb-date]");
    if (!cell) return tip.hidePopover();
    const sha = commitAt(cell);
    const commit = active.commits[sha];
    tip.firstElementChild.textContent =
      commit.author + " · " + date(commit.time, true) + " · " + sha.slice(0, 9);
    tip.lastElementChild.textContent = commit.summary;
    tip.showPopover();
    const rect = cell.getBoundingClientRect();
    tip.style.left = Math.min(rect.right + 5, innerWidth - tip.offsetWidth - 8) + "px";
    const above = rect.top - tip.offsetHeight - 5;
    tip.style.top = (above >= 8 ? above : rect.bottom + 5) + "px";
  }
  content.onpointerleave = content.onscroll = () => {
    if (active) tip.hidePopover();
  };
  return {
    bind(params, enabled) {
      source = params;
      toggle.hidden = false;
      if (enabled) enable();
    },
    clear() {
      disable();
      toggle.hidden = true;
      toggle.title = title;
      toggle.classList.remove("gb-failed");
      source = null;
    },
    enabled: () => !!active,
    disable,
    schedule,
  };
}
