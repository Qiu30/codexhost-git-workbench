import { FileTree } from "@pierre/trees";

// Only the view uses compact keys. Git operations and history retain the original paths.
export function fileTree(
  host,
  files,
  prefs,
  { roots = [], selected, expanded, onExpand, onSelect, states },
) {
  const children = new Map();
  const counts = new Map();
  const paths = [...files.keys()];
  const grouped = roots.length > 0;
  let separator = "∕";
  while (paths.some((path) => path.includes(separator)))
    separator = String.fromCodePoint(separator.codePointAt(0) + 1);
  for (const path of paths) {
    if (grouped) {
      const group = path.slice(0, path.indexOf("/") + 1);
      counts.set(group, (counts.get(group) ?? 0) + 1);
    }
    if (prefs.compact === false) continue;
    let parent = "";
    for (const segment of path.split("/")) {
      const first = children.get(parent);
      if (first !== segment) children.set(parent, first === undefined ? segment : null);
      parent += segment + "/";
    }
  }
  const original = new Map(),
    display = new Map(),
    labels = new Map();
  for (const path of paths) {
    const parts = path.split("/");
    let prefix = "",
      key = "",
      chain = [];
    for (let i = 0; i < parts.length - 1; i++) {
      prefix += parts[i] + "/";
      chain.push(parts[i]);
      if (i < parts.length - 2 && !(grouped && i === 0) && children.get(prefix)) continue;
      key += chain.join(separator) + "/";
      original.set(key, prefix);
      if (chain.length > 1) labels.set(key, chain.join("/"));
      chain = [];
    }
    key += parts.at(-1);
    original.set(key, path);
    display.set(path, key);
  }

  const tree = new FileTree({
    itemHeight: 25,
    density: "compact",
    search: false,
    paths: [...display.values()],
    rootOrder: roots,
    icons: { set: "standard", colored: true },
    initialExpansion: expanded ? "closed" : "open",
    initialExpandedPaths: expanded,
    initialSelectedPaths: selected ? [display.get(selected)] : [],
    flattenEmptyDirectories: false,
    gitStatus: paths
      .filter((path) => states[files.get(path).status])
      .map((path) => ({ path: display.get(path), status: states[files.get(path).status] })),
    getRowAttributes(row) {
      const path = original.get(row.path);
      const file = files.get(path);
      const title =
        file?.path ?? (grouped && !counts.has(path) ? path.slice(path.indexOf("/") + 1) : path);
      return {
        "data-gw-file": file ? path : undefined,
        "data-gw-title": file?.oldPath ? file.oldPath + " → " + title : (file?.source ?? title),
        "data-gw-chain": labels.get(row.path),
        "data-gw-stat":
          file?.added != null && !file.binary && states[file.status] ? "true" : undefined,
      };
    },
    renderRowDecoration({ item }) {
      const path = original.get(item.path);
      const f = files.get(path);
      if (!f) return counts.has(path) ? { text: String(counts.get(path)) } : null;
      if (f.binary) return { text: "二进制" };
      if (f.fragments) return f.fragments.length > 1 ? { text: f.fragments.length + " 段" } : null;
      if (f.added == null) return { text: f.status === "U" ? "冲突" : "新增" };
      const status = states[f.status] ? "" : f.status;
      const stats = prefs.showStats === false ? "" : "+" + f.added + " −" + f.removed;
      return status || stats ? { text: (status + " " + stats).trim() } : null;
    },
    onSelectionChange: (items) => onSelect(original.get(items.at(-1))),
    onExpandedChange: () => onExpand?.(tree.getExpandedPaths()),
    unsafeCSS: `
      :is([data-gw-chain],[data-gw-file]) [data-item-section="content"][data-label] > :first-child {display:none}
      :is([data-gw-chain],[data-gw-file]) [data-item-section="content"][data-label]::before {
        content:attr(data-label); overflow:hidden; white-space:pre; text-overflow:ellipsis;
      }
      [data-gw-stat] [data-tight] [data-item-section="decoration"] {display:none}
    `,
  });
  tree.render({ containerWrapper: host });
  const shadow = tree.getFileTreeContainer().shadowRoot;
  const ctx = document.createElement("canvas").getContext("2d");
  const measured = new WeakMap();
  function shorten() {
    const pending = [];
    for (const row of shadow.querySelectorAll("[data-gw-chain], [data-gw-file]")) {
      const content = row.querySelector('[data-item-section="content"]');
      const width = content.clientWidth;
      if (!width) continue;
      const path = row.dataset.gwFile ?? row.dataset.gwChain;
      const prior = measured.get(content);
      if (prior?.width === width && prior.path === path) continue;
      measured.set(content, { width, path });
      const style = getComputedStyle(content);
      const font = style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
      pending.push({ row, content, width, font });
    }
    // Finish reading layout before changing any labels in the virtual window.
    for (const { row, content, width, font } of pending) {
      ctx.font = font;
      const fits = (text) => ctx.measureText(text).width <= width - 5;
      if (row.dataset.gwFile) {
        const name = row.dataset.gwFile.split("/").at(-1);
        const stat = content.querySelector('[data-item-section="decoration"]')?.textContent ?? "";
        content.toggleAttribute("data-tight", !fits(name + "  " + stat));
        if (fits(name)) {
          content.removeAttribute("data-label");
          continue;
        }
        const dot = name.lastIndexOf(".");
        const stem = Array.from(dot > 0 ? name.slice(0, dot) : name);
        const ext = dot > 0 ? name.slice(dot) : "";
        let label = "…" + ext;
        let low = 1, high = stem.length - 1;
        while (low <= high) {
          const n = Math.floor((low + high) / 2);
          const end = Math.floor(n * 0.4);
          const candidate =
            stem.slice(0, n - end).join("") + "…" + stem.slice(stem.length - end).join("") + ext;
          if (fits(candidate)) {
            label = candidate;
            low = n + 1;
          } else high = n - 1;
        }
        content.dataset.label = label;
        continue;
      }
      const parts = row.dataset.gwChain.split("/");
      let label = row.dataset.gwChain;
      if (!fits(label)) {
        label = "…/" + parts.at(-1);
        for (let i = parts.length - 1; i > 0; i--) {
          const tail = "…/" + parts.slice(i).join("/");
          if (!fits(tail)) break;
          const withRoot = parts[0] + "/" + tail;
          if (i > 1 && fits(withRoot)) label = withRoot;
          else if (label.startsWith("…/") || i >= parts.length - 3) label = tail;
          else break;
        }
      }
      content.dataset.label = label;
    }
  }
  const mutations = new MutationObserver(shorten);
  const size = new ResizeObserver(shorten);
  mutations.observe(shadow, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ["data-gw-chain", "data-gw-file"],
  });
  size.observe(host);
  shorten();
  return {
    reveal(path) {
      const key = display.get(path);
      for (let i = key.indexOf("/"); i >= 0; i = key.indexOf("/", i + 1)) {
        const dir = tree.getItem(key.slice(0, i + 1));
        if (!dir.isExpanded()) dir.expand();
      }
      if (!tree.getItem(key).isSelected()) tree.restoreSelection([key], key);
      tree.scrollToPath(key, { offset: "nearest" });
    },
    orderedFiles: () =>
      tree
        .getVisibleRows(0, tree.getVisibleCount())
        .filter((r) => r.kind === "file")
        .map((r) => original.get(r.path)),
    getExpandedPaths: () => tree.getExpandedPaths(),
    expandAll: (open) =>
      tree.setExpandedPaths(open ? [...original.keys()].filter((k) => k.endsWith("/")) : []),
    cleanUp() {
      mutations.disconnect();
      size.disconnect();
      tree.cleanUp();
    },
  };
}
