import {
  Virtualizer,
  observeElementRect,
  observeElementOffset,
  elementScroll,
} from "@tanstack/virtual-core";
import { graphRows, drawGraph } from "./graph.mjs";
import { badge, escape, date } from "./ui.mjs";

export function commitLog(find, onSelect, loadMore) {
  const scroll = find(".gw-scroll");
  const rows = find(".gw-rows");
  const message = find(".gw-more");
  const side = find(".gw-side");
  const body = find(".gw-body");
  let mobile = false, expanded = -1;
  const rowHeight = () => mobile ? 38 : 26;
  let list = [],
    layout,
    selected,
    contextSha,
    head,
    refs,
    lastStep,
    filtered;
  const options = {
    count: 0,
    getScrollElement: () => scroll,
    estimateSize: (index) => rowHeight() + (index === expanded ? side.offsetHeight : 0),
    overscan: 8,
    observeElementRect,
    observeElementOffset,
    scrollToFn: elementScroll,
    onChange: paint,
  };
  const virtual = new Virtualizer(options);

  function paint() {
    const items = virtual.getVirtualItems();
    const maxLanes = Math.max(1, ...items.map(({ index }) => list[index].graph?.width ?? 1));
    const gaps = Math.max(1, maxLanes - 1);
    const step = mobile ? Math.min(12, 48 / gaps) : Math.max(10, Math.min(12, 90 / gaps));
    rows.classList.toggle("gw-dense", maxLanes > 10);
    rows.style.setProperty("--lanes", (filtered ? 0 : 16 + step * (maxLanes - 1)) + "px");
    rows.style.height = virtual.getTotalSize() + "px";
    // The virtual window is contiguous. Only a change in lane spacing invalidates retained SVGs.
    if (!items.length || step !== lastStep) rows.replaceChildren();
    lastStep = step;
    if (!items.length) return;
    const first = items[0].index;
    const last = items.at(-1).index;
    while (rows.firstElementChild && +rows.firstElementChild.dataset.index < first)
      rows.firstElementChild.remove();
    while (rows.lastElementChild && +rows.lastElementChild.dataset.index > last)
      rows.lastElementChild.remove();
    const prepend = rows.firstElementChild ? +rows.firstElementChild.dataset.index - first : 0;
    const append = prepend + rows.childElementCount;
    if (prepend) rows.insertAdjacentHTML("afterbegin", html(items.slice(0, prepend)));
    if (append < items.length) rows.insertAdjacentHTML("beforeend", html(items.slice(append)));
    if (last >= list.length - 5 && scroll.clientHeight) loadMore();

    function html(visible) {
      return visible.map(({ index, start }) => {
        const { commit: c, graph } = list[index];
        const tags = refs.get(c.sha) ?? [];
        const tip = tags.map((r) => r.name).join(", ");
        const isHead = c.sha === head;
        return `<div class="gw-row" data-index="${index}" data-sha="${c.sha}" role="option" aria-selected="${selected === c.sha}"${contextSha === c.sha ? ' data-context="true"' : ""}
        ${mobile ? 'aria-expanded="' + (index === expanded) + '"' : ""} style="top:${start}px">
        <span class="gw-name" title="${escape(c.author)}">${escape(c.author)}</span>
        <span class="gw-rail">${filtered ? "" : drawGraph(graph, step, isHead, c.parents.length > 1)}</span>
        <span class="gw-subject" title="${escape(c.subject)}" data-head="${isHead}">${escape(c.subject)}</span>
        ${
          tags.length
            ? '<span class="gw-labels" title="' +
              escape(tip) +
              '">' +
              badge(tags[0]) +
              (tags.length > 1 ? "<small>+" + (tags.length - 1) + "</small>" : "") +
              "</span>"
            : ""
        }
        <time title="${date(c.time, true)} · ${c.sha}">${date(c.time, false, mobile)}</time>
      </div>`;
      }).join("");
    }
  }

  function expand(index) {
    expanded = index;
    side.classList.toggle("gw-inline", index >= 0);
    side.style.top = index >= 0 ? (index + 1) * rowHeight() + "px" : "";
    // Changing a row's size also changes the absolute offsets of retained rows.
    rows.replaceChildren();
    virtual.measure();
    if (index >= 0) virtual.scrollToIndex(index, { align: "start" });
  }

  function select(index, focus = false, align = "auto") {
    const item = list[index];
    if (!item) return;
    selected = item.commit.sha;
    if (mobile && !focus) expand(expanded === index ? -1 : index);
    else if (mobile && expanded >= 0 && expanded !== index) expand(index);
    if (focus) virtual.scrollToIndex(index, { align });
    rows.querySelector('[aria-selected="true"]')?.setAttribute("aria-selected", "false");
    rows.querySelector('[data-index="' + index + '"]')?.setAttribute("aria-selected", "true");
    onSelect(selected, focus);
  }
  scroll.onclick = (event) => {
    const row = event.target.closest(".gw-row");
    if (row) select(+row.dataset.index);
  };
  scroll.onkeydown = (event) => {
    if (side.contains(event.target)) return;
    if (!list.length || !["ArrowUp", "ArrowDown", "Enter"].includes(event.key)) return;
    event.preventDefault();
    const index = list.findIndex((item) => item.commit.sha === selected);
    const delta = event.key === "ArrowUp" ? -1 : event.key === "ArrowDown" ? 1 : 0;
    select(Math.max(0, Math.min(list.length - 1, index + delta)), event.key !== "Enter");
  };
  const dispose = virtual._didMount();
  virtual._willUpdate();
  return {
    dispose,
    commitAt(index) {
      return list[index]?.commit ?? null;
    },
    setContextSha(sha) {
      contextSha = sha ?? null;
      for (const el of rows.querySelectorAll('[data-context="true"]'))
        delete el.dataset.context;
      if (contextSha) {
        const el = rows.querySelector('[data-sha="' + contextSha + '"]');
        if (el) el.dataset.context = "true";
      }
    },
    setMobile(value) {
      if (mobile === value) return;
      const first = virtual.range?.startIndex ?? 0;
      mobile = value;
      (mobile ? scroll : body).append(side);
      expand(-1);
      scroll.scrollTop = first * rowHeight();
    },
    get count() {
      return list.length;
    },
    reset(repo, simple) {
      if (expanded >= 0) expand(-1);
      rows.replaceChildren();
      selected = null;
      head = repo.head;
      refs = repo.bySha;
      filtered = simple;
      list = [];
      layout = graphRows();
      scroll.scrollTop = 0;
      scroll.scrollLeft = 0;
      virtual.setOptions({ ...options, count: 0 });
      paint();
      message.textContent = "读取提交中…";
    },
    replace(repo, commits, simple) {
      const refKey = (map, sha) =>
        map?.get(sha)?.map((r) => r.kind + ":" + r.name).join("\0") ?? "";
      if (
        head === repo.head &&
        filtered === simple &&
        list.length === commits.length &&
        commits.every(
          (c, i) =>
            list[i].commit.sha === c.sha &&
            refKey(refs, c.sha) === refKey(repo.bySha, c.sha),
        )
      ) {
        refs = repo.bySha;
        return selected;
      }
      const keepSha = selected;
      const { scrollTop, scrollLeft } = scroll;
      const expandedSha = expanded >= 0 ? list[expanded]?.commit.sha : null;
      head = repo.head;
      refs = repo.bySha;
      filtered = simple;
      layout = graphRows();
      list = commits.map((commit) => ({
        commit,
        graph: filtered ? null : layout(commit),
      }));
      if (!list.some((item) => item.commit.sha === keepSha)) selected = list[0]?.commit.sha ?? null;
      if (mobile && expandedSha) {
        const nextExpanded = list.findIndex((item) => item.commit.sha === expandedSha);
        expanded = nextExpanded;
        side.classList.toggle("gw-inline", nextExpanded >= 0);
        side.style.top = nextExpanded >= 0 ? (nextExpanded + 1) * rowHeight() + "px" : "";
      }
      rows.replaceChildren();
      virtual.setOptions({ ...options, count: list.length });
      if (mobile && expanded >= 0) virtual.measure();
      if (selected && selected === keepSha) {
        scroll.scrollTop = Math.min(scrollTop, Math.max(0, virtual.getTotalSize() - scroll.clientHeight));
        scroll.scrollLeft = scrollLeft;
      } else {
        scroll.scrollTop = 0;
        scroll.scrollLeft = 0;
      }
      paint();
      return selected;
    },
    append(commits, first) {
      for (const commit of commits) {
        const graph = filtered ? null : layout(commit);
        list.push({ commit, graph });
      }
      virtual.setOptions({ ...options, count: list.length });
      paint();
      if (first) select(0, true);
    },
    jump(sha) {
      const index = list.findIndex((item) => item.commit.sha === sha);
      if (index < 0) return false;
      select(index, true, "center");
      if (mobile && expanded !== index) expand(index);
      return true;
    },
    message(text, retry) {
      message.textContent = text;
      if (retry) {
        const button = document.createElement("button");
        button.textContent = "重试";
        button.onclick = retry;
        message.append(button);
      }
    },
  };
}
