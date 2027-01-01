import {
  FileDiff,
  i18n,
  parseDiffFromFile,
  parsePatchFiles,
  registerCustomLanguage,
  registerCustomTheme,
} from "@pierre/diffs";
import light from "@pierre/theme/pierre-light";
import dark from "@pierre/theme/pierre-dark";
import { button, icon } from "./ui.mjs";
import { comparisons } from "./changes.mjs";
import { blameCSS, setupBlame } from "./blame.mjs";

registerCustomTheme(light.name, async () => light);
registerCustomTheme(dark.name, async () => dark);
i18n.set({
  locale: "zh-CN",
  messages: {
    unmodifiedLines: "{count, plural, other {# 行未修改}}",
    expandAll: "展开全部",
    expandLine: "显示完整行",
    noNewlineAtEndOfFile: "文件末尾没有换行",
  },
});

let syntaxAssets;
function registerGrammars(assets) {
  const registered = !!syntaxAssets;
  syntaxAssets = assets;
  if (registered) return;
  const cache = new Map();
  function grammar(name) {
    if (!cache.has(name)) {
      cache.set(
        name,
        fetch(syntaxAssets.url("assets/syntax/" + name + ".json")).then((response) => {
          if (!response.ok) throw new Error("高亮语法加载失败：" + name + " · " + response.status);
          return response.json();
        }),
      );
    }
    return cache.get(name);
  }
  for (const [lang, names] of Object.entries(WORKBENCH_LANGUAGES)) {
    registerCustomLanguage(lang, async () => ({ default: await Promise.all(names.map(grammar)) }));
  }
}

export function mountDiff(container, api, prefs, save, jumpToCommit, getRepo, review = false) {
  registerGrammars(api.assets);
  const root = document.createElement("div");
  root.className = review ? "gw-diff gd-review" : "gw-diff gd-inline";
  container.append(root);
  root.innerHTML = `
    <header>
      <div class="gd-line gd-file">
        <div class="gd-name"><span></span><strong></strong></div>
        ${button("copy", "Copy", "复制文件路径")}${button("reload", "RefreshCw", "刷新差异")}
      </div>
      <div class="gd-line gd-summary">
        <span class="gd-base"></span><span class="gd-stat"></span>
      </div>
      <button data-act="blame" title="在并排差异中显示两侧的 Git Blame" aria-pressed="false" hidden>${icon("UserRound", 14)}<span>Blame</span></button>
      <div class="gd-line gd-toolbar">
        <div class="gd-segment">
          <button data-mode="auto">自动</button>
          <button data-mode="unified" title="统一视图">${icon("Rows2", 14)}<span>统一</span></button>
          <button data-mode="split" title="并排视图">${icon("Columns2", 14)}<span>并排</span></button>
        </div>
        <span class="gd-space"></span>
        ${review ? button("whitespace", "Pilcrow", "忽略行首和行尾空白") + button("wrap", "WrapText", "自动换行") + button("all", "ChevronsUpDown", "展开全部上下文") + "<i></i>" : ""}
        ${button("up", "ArrowUp", "上一处更改" + (review ? " (Shift+F7)" : ""))}<span class="gd-pos" title="当前变更位置"></span>${button("down", "ArrowDown", "下一处更改" + (review ? " (F7)" : ""))}
        ${review ? "" : button("review", "Maximize2", "放大查看差异")}
      </div>
    </header>
    <div class="gd-versions" hidden><span></span><span></span></div>
    <div class="gd-content" tabindex="0" aria-label="代码差异"></div>
    <div class="gb-tip" popover="manual"><strong></strong><span></span></div>`;
  const find = (s) => root.querySelector(s);
  const action = (id) => find('[data-act="' + id + '"]');
  const content = find(".gd-content");
  const versions = find(".gd-versions");
  const modes = root.querySelectorAll("[data-mode]");
  const modeKey = review ? "diffMode" : "previewMode";
  const views = [];
  function discardViews() {
    for (const view of views) view.cleanUp();
    views.length = 0;
  }
  let target,
    style,
    mode = prefs[modeKey] ?? "auto";
  let revision = 0,
    positions = [],
    pos = -1;
  const theme = () => (document.body.hasAttribute("data-ds-dark-theme") ? "dark" : "light");
  const blame = setupBlame(root, api, layout, jumpToCommit);

  function displayOptions() {
    return {
      diffStyle: style,
      overflow: review && prefs.wrap ? "wrap" : "scroll",
      expandUnchanged: review && target?.scope !== "remerge" && !!prefs.all,
    };
  }
  function layout() {
    const current = blame.enabled() ? "split" : mode;
    const next = current === "auto" ? (root.clientWidth >= 900 ? "split" : "unified") : current;
    for (const btn of modes) btn.setAttribute("aria-pressed", String(btn.dataset.mode === current));
    versions.hidden = !review || !views.length || next !== "split";
    if (next === style) return;
    style = next;
    for (const view of views) {
      view.setOptions({ ...view.options, ...displayOptions() });
      view.rerender();
    }
  }
  for (const btn of modes)
    btn.onclick = () => {
      if (btn.dataset.mode !== "split") blame.disable();
      prefs[modeKey] = mode = btn.dataset.mode;
      save();
      layout();
    };

  function updatePosition() {
    find(".gd-pos").textContent = pos + 1 + "/" + positions.length;
    action("up").disabled = action("down").disabled = !positions.length;
  }
  function jump(delta) {
    if (!positions.length) return;
    pos = (pos + delta + positions.length) % positions.length;
    const { side, line, index } = positions[pos];
    const selector = '[data-line="' + line + '"][data-line-type="change-' + side + '"]';
    const row = content.children[index]?.shadowRoot?.querySelector(selector);
    if (row)
      content.scrollTop +=
        row.getBoundingClientRect().top -
        content.getBoundingClientRect().top -
        content.clientHeight * 0.28;
    updatePosition();
  }

  function message(text) {
    const hint = document.createElement("div");
    hint.className = "gd-hint";
    hint.textContent = text;
    content.replaceChildren(hint);
  }

  function snapshot() {
    return { top: content.scrollTop, pos, mode, blame: blame.enabled() };
  }

  function prepare(state) {
    const { path, scope = "commit", sha, fragments } = target;
    target.preview = undefined;
    blame.clear();
    discardViews();
    versions.hidden = true;
    mode = state?.mode ?? prefs[modeKey] ?? "auto";
    find("header").hidden = false;
    find(".gd-name").title = target.source ?? path;
    action("reload").hidden = !!fragments;
    root.classList.toggle("gd-remerge", scope === "remerge");
    if (review) action("all").hidden = action("whitespace").hidden = scope === "remerge";
    find(".gd-name span").textContent = path.slice(0, path.lastIndexOf("/") + 1);
    find(".gd-name strong").textContent = path.split("/").at(-1);
    find(".gd-stat").textContent = "";
    find(".gd-base").textContent = fragments
      ? "修改前 → 修改后"
      : scope === "commit"
        ? sha.slice(0, 9)
        : scope === "remerge" ? "冲突现场 → " + sha.slice(0, 9) : comparisons[scope];
    positions = [];
    pos = -1;
    updatePosition();
    content.scrollTop = 0;
    message("正在读取代码差异…");
    layout();
  }

  async function load(state, previous, refresh = false) {
    const id = ++revision;
    const { path, oldPath, scope = "commit", sha, cwd, fragments } = target;
    if (!previous) prepare(state);
    try {
      const data = fragments?.[0] ??
        (await api.backend.invoke("diff", {
          cwd, sha, scope, path, refresh,
          ...(oldPath && { oldPath }),
          ...(previous !== undefined && { previous }),
        }));
      if (id !== revision || api.signal.aborted) return;
      if (data.unchanged) return;
      if (previous) {
        state = snapshot();
        prepare(state);
      }
      target.preview = data.preview;
      if (data.notice) return message(data.notice);
      const { oldFile, newFile, base, status, patch } = data;
      if (patch) find(".gd-base").textContent = data.label;
      if (!fragments && scope === "commit")
        find(".gd-base").textContent = (base?.slice(0, 9) ?? "根提交") + " → " + sha.slice(0, 9);
      const [before, after] = find(".gd-base").textContent.split(" → ");
      versions.firstElementChild.textContent = patch || oldFile ? before : "空文件";
      versions.lastElementChild.textContent = patch || newFile ? after : "已删除";
      if (oldFile && newFile && oldFile.name !== newFile.name) {
        find(".gd-name").title = oldFile.name + " → " + newFile.name;
        find(".gd-name span").textContent =
          oldFile.name + " → " + find(".gd-name span").textContent;
      } else if (patch && data.oldPath && data.oldPath !== path) {
        find(".gd-name").title = data.oldPath + " → " + path;
        find(".gd-name span").textContent =
          data.oldPath + " → " + find(".gd-name span").textContent;
      }
      if (!patch && !(fragments?.length > 1) && (oldFile?.contents ?? "") === (newFile?.contents ?? "")) {
        return message(
          {
            R: "仅重命名，文件内容未变",
            C: "仅复制，文件内容未变",
            A: "新增空文件",
            D: "删除空文件",
          }[status ?? target.status] ?? "没有文本差异",
        );
      }
      const parsed = patch
        ? parsePatchFiles(patch).flatMap((part) => part.files)
        : (fragments ?? [data]).map((part) => parseDiffFromFile(part.oldFile, part.newFile, {
            context: 3,
            ignoreWhitespace: review && !!prefs.whitespace,
          }));
      const diffs = parsed.filter((diff) => diff.hunks.length);
      if (!diffs.length) return message(patch ? "没有可显示的文本差异" : "忽略行首和行尾空白后没有差异");
      if (!fragments && !patch) blame.bind({ cwd, preview: data.preview }, state?.blame);
      let added = 0,
        removed = 0;
      for (const [index, diff] of diffs.entries())
        for (const hunk of diff.hunks) {
          added += hunk.additionLines;
          removed += hunk.deletionLines;
          for (const block of hunk.hunkContent)
            if (block.type === "change") {
              const side = block.additions ? "addition" : "deletion";
              // Patch indices omit skipped context. The rendered rows use original line numbers.
              const line = block[side + "LineIndex"] + (diff.isPartial
                ? hunk[side + "Start"] - hunk[side + "LineIndex"] : 1);
              positions.push({ index, side, line });
            }
        }
      pos = positions.length ? Math.max(0, Math.min(state?.pos ?? 0, positions.length - 1)) : -1;
      updatePosition();
      find(".gd-stat").innerHTML = "<span>+" + added + "</span> <span>−" + removed + "</span>";
      content.replaceChildren();
      layout();
      for (const [index, diff] of diffs.entries()) {
        const view = new FileDiff({
          theme: { light: light.name, dark: dark.name },
          themeType: theme(),
          preferredHighlighter: "shiki-js",
          disableFileHeader: true,
          tokenizeMaxLineLength: 2000,
          ...(!fragments && !patch && { unsafeCSS: blameCSS, onPostRender: blame.schedule }),
          ...displayOptions(),
          lineDiffType: "char",
          diffIndicators: "classic",
          hunkSeparators: "line-info",
          maxLineDiffLength: 1200,
        });
        views.push(view);
        view.render({ fileDiff: diff, containerWrapper: content });
        if (diffs.length > 1)
          content.lastElementChild.dataset.fragment =
            "改动片段 " + (index + 1) + " / " + diffs.length;
      }
      versions.hidden = !review || style !== "split";
      if (state?.top) content.scrollTop = state.top;
    } catch (error) {
      if (id !== revision || api.signal.aborted) return;
      if (previous) prepare(state);
      target.preview = undefined;
      message(error.message);
    }
  }
  action("up").onclick = () => jump(-1);
  action("down").onclick = () => jump(1);
  action("reload").onclick = () => load(snapshot(), undefined, true);
  if (review) {
    for (const key of ["wrap", "all", "whitespace"]) {
      const btn = action(key);
      btn.setAttribute("aria-pressed", String(!!prefs[key]));
      btn.onclick = () => {
        prefs[key] = !prefs[key];
        btn.setAttribute("aria-pressed", String(prefs[key]));
        save();
        if (key === "whitespace") load(snapshot());
        else
          for (const view of views) {
            view.setOptions({ ...view.options, ...displayOptions() });
            view.rerender();
          }
      };
    }
  }
  action("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(target.source ?? target.path);
      action("copy").innerHTML = icon("Check");
      setTimeout(() => (action("copy").innerHTML = icon("Copy")), 1200);
    } catch (e) {
      action("copy").title = e.message;
    }
  };
  const size = new ResizeObserver(([entry]) => {
    if (entry.contentRect.width) layout();
  });
  size.observe(root);
  const colors = new MutationObserver(() => {
    for (const view of views) view.setThemeType(theme());
  });
  colors.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
  function clear() {
    revision++;
    blame.clear();
    discardViews();
    target = null;
    find("header").hidden = versions.hidden = true;
    message("选择文件预览差异，双击进入文件审查");
  }
  clear();
  return {
    show(file, sha = null, state) {
      const cwd = getRepo()?.root;
      if (
        target?.preview &&
        !file.fragments &&
        target.cwd === cwd &&
        target.sha === sha &&
        target.path === file.path &&
        target.scope === file.scope
      ) {
        load(state ?? snapshot(), target.preview);
        return;
      }
      target = { ...file, cwd, sha };
      load(state);
    },
    onExpand(open) {
      action("review").onclick = open;
    },
    jump,
    snapshot,
    clear,
    dispose() {
      revision++;
      blame.clear();
      size.disconnect();
      colors.disconnect();
      discardViews();
      root.remove();
    },
  };
}
