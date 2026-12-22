import {
  FileDiff,
  i18n,
  parseDiffFromFile,
  registerCustomLanguage,
  registerCustomTheme,
} from "@pierre/diffs";
import light from "@pierre/theme/pierre-light";
import dark from "@pierre/theme/pierre-dark";
import { button, icon } from "./ui.mjs";
import { comparisons } from "./changes.mjs";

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

export function mountDiff(container, api, prefs, save, review = false) {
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
    <div class="gd-content" tabindex="0" aria-label="代码差异"></div>`;
  const find = (s) => root.querySelector(s);
  const action = (id) => find('[data-act="' + id + '"]');
  const content = find(".gd-content");
  const versions = find(".gd-versions");
  const modes = root.querySelectorAll("[data-mode]");
  const modeKey = review ? "diffMode" : "previewMode";
  let target,
    view,
    style,
    mode = prefs[modeKey] ?? "auto";
  let revision = 0,
    positions = [],
    pos = -1;
  const theme = () => (document.body.hasAttribute("data-ds-dark-theme") ? "dark" : "light");

  function displayOptions() {
    return {
      diffStyle: style,
      overflow: review && prefs.wrap ? "wrap" : "scroll",
      expandUnchanged: review && !!prefs.all,
    };
  }
  function layout() {
    const next = mode === "auto" ? (root.clientWidth >= 900 ? "split" : "unified") : mode;
    for (const btn of modes) btn.setAttribute("aria-pressed", String(btn.dataset.mode === mode));
    versions.hidden = !review || !view || next !== "split";
    if (next === style) return;
    style = next;
    if (view) {
      view.setOptions({ ...view.options, ...displayOptions() });
      view.rerender();
    }
  }
  for (const btn of modes)
    btn.onclick = () => {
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
    const { side, line } = positions[pos];
    const selector = '[data-line="' + line + '"][data-line-type="change-' + side + '"]';
    const row = content.firstElementChild?.shadowRoot?.querySelector(selector);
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
    return { top: content.scrollTop, pos, mode };
  }

  async function load(state) {
    const id = ++revision;
    const { path, scope = "commit", sha, cwd } = target;
    view?.cleanUp();
    view = null;
    versions.hidden = true;
    mode = state?.mode ?? prefs[modeKey] ?? "auto";
    find("header").hidden = false;
    find(".gd-name").title = path;
    find(".gd-name span").textContent = path.slice(0, path.lastIndexOf("/") + 1);
    find(".gd-name strong").textContent = path.split("/").at(-1);
    find(".gd-stat").textContent = "";
    find(".gd-base").textContent = scope === "commit" ? sha.slice(0, 9) : comparisons[scope];
    positions = [];
    pos = -1;
    updatePosition();
    content.scrollTop = 0;
    message("正在读取代码差异…");
    layout();
    try {
      const data = await api.backend.invoke("diff", { cwd, sha, scope, path });
      if (id !== revision || api.signal.aborted) return;
      if (data.notice) return message(data.notice);
      const { oldFile, newFile, base, status } = data;
      if (scope === "commit")
        find(".gd-base").textContent = (base?.slice(0, 9) ?? "根提交") + " → " + sha.slice(0, 9);
      const [before, after] = find(".gd-base").textContent.split(" → ");
      versions.firstElementChild.textContent = oldFile ? before : "空文件";
      versions.lastElementChild.textContent = newFile ? after : "已删除";
      if (oldFile && newFile && oldFile.name !== newFile.name) {
        find(".gd-name").title = oldFile.name + " → " + newFile.name;
        find(".gd-name span").textContent =
          oldFile.name + " → " + find(".gd-name span").textContent;
      }
      if ((oldFile?.contents ?? "") === (newFile?.contents ?? "")) {
        return message(
          {
            R: "仅重命名，文件内容未变",
            C: "仅复制，文件内容未变",
            A: "新增空文件",
            D: "删除空文件",
          }[status] ?? "没有文本差异",
        );
      }
      const diff = parseDiffFromFile(oldFile, newFile, {
        context: 3,
        ignoreWhitespace: review && !!prefs.whitespace,
      });
      if (!diff.hunks.length) return message("忽略行首和行尾空白后没有差异");
      let added = 0,
        removed = 0;
      for (const hunk of diff.hunks) {
        added += hunk.additionLines;
        removed += hunk.deletionLines;
        for (const block of hunk.hunkContent)
          if (block.type === "change") {
            positions.push(
              block.additions
                ? { side: "addition", line: block.additionLineIndex + 1 }
                : { side: "deletion", line: block.deletionLineIndex + 1 },
            );
          }
      }
      pos = positions.length ? Math.max(0, Math.min(state?.pos ?? 0, positions.length - 1)) : -1;
      updatePosition();
      find(".gd-stat").innerHTML = "<span>+" + added + "</span> <span>−" + removed + "</span>";
      content.replaceChildren();
      layout();
      view = new FileDiff({
        theme: { light: light.name, dark: dark.name },
        themeType: theme(),
        preferredHighlighter: "shiki-js",
        ...displayOptions(),
        disableFileHeader: true,
        lineDiffType: "char",
        diffIndicators: "classic",
        hunkSeparators: "line-info",
        maxLineDiffLength: 1200,
        tokenizeMaxLineLength: 2000,
      });
      versions.hidden = !review || style !== "split";
      view.render({ fileDiff: diff, containerWrapper: content });
      if (state?.top) content.scrollTop = state.top;
    } catch (error) {
      if (id === revision && !api.signal.aborted) message(error.message);
    }
  }
  action("up").onclick = () => jump(-1);
  action("down").onclick = () => jump(1);
  action("reload").onclick = () => load(snapshot());
  if (review) {
    for (const key of ["wrap", "all", "whitespace"]) {
      const btn = action(key);
      btn.setAttribute("aria-pressed", String(!!prefs[key]));
      btn.onclick = () => {
        prefs[key] = !prefs[key];
        btn.setAttribute("aria-pressed", String(prefs[key]));
        save();
        if (key === "whitespace") load(snapshot());
        else if (view) {
          view.setOptions({ ...view.options, ...displayOptions() });
          view.rerender();
        }
      };
    }
  }
  action("copy").onclick = async () => {
    try {
      await navigator.clipboard.writeText(target.path);
      action("copy").innerHTML = icon("Check");
      setTimeout(() => (action("copy").innerHTML = icon("Copy")), 1200);
    } catch (e) {
      action("copy").title = e.message;
    }
  };
  const size = new ResizeObserver(layout);
  size.observe(root);
  const colors = new MutationObserver(() => view?.setThemeType(theme()));
  colors.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
  function clear() {
    revision++;
    view?.cleanUp();
    view = target = null;
    find("header").hidden = versions.hidden = true;
    message("选择文件预览差异，双击进入文件审查");
  }
  clear();
  return {
    show(file, sha = null, state) {
      target = { ...file, cwd: api.session.getActive().cwd, sha };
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
      size.disconnect();
      colors.disconnect();
      view?.cleanUp();
      root.remove();
    },
  };
}
