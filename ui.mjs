import {
  createElement,
  GitBranch,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Maximize2,
  Minimize2,
  ChevronDown,
  ChevronsUp,
  ChevronsDown,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderTree,
  Copy,
  Search,
  UserRound,
  Tag,
  Star,
  X,
  Check,
  Layers,
  Crosshair,
  FileDiff,
  ChevronLeft,
  ChevronRight,
  ArrowUp,
  ArrowUpRight,
  ArrowDown,
  ArrowDownLeft,
  CircleDashed,
  Columns2,
  Rows2,
  ArrowLeft,
  ArrowRight,
  WrapText,
  Pilcrow,
  Settings2,
  GitBranchPlus,
  CloudDownload,
  CloudUpload,
  GitCommitHorizontal,
  GitMerge,
  Cloud,
  Cherry,
  Undo2,
  RotateCcw,
  Trash2,
  Plus,
  Minus,
  History,
  Folder,
  FileText,
  Sparkles,
} from "lucide";

const icons = {
  GitBranch,
  PanelLeft,
  PanelRight,
  RefreshCw,
  Maximize2,
  Minimize2,
  ChevronDown,
  ChevronsUp,
  ChevronsDown,
  ChevronsDownUp,
  ChevronsUpDown,
  FolderTree,
  Copy,
  Search,
  UserRound,
  Tag,
  Star,
  X,
  Check,
  Layers,
  Crosshair,
  FileDiff,
  ChevronLeft,
  ChevronRight,
  ArrowUp,
  ArrowUpRight,
  ArrowDown,
  ArrowDownLeft,
  CircleDashed,
  Columns2,
  Rows2,
  ArrowLeft,
  ArrowRight,
  WrapText,
  Pilcrow,
  Settings2,
  GitBranchPlus,
  CloudDownload,
  CloudUpload,
  GitCommitHorizontal,
  GitMerge,
  Cloud,
  Cherry,
  Undo2,
  RotateCcw,
  Trash2,
  Plus,
  Minus,
  History,
  Folder,
  FileText,
  Sparkles,
};

export function icon(name, size = 15) {
  return createElement(icons[name], {
    width: size,
    height: size,
    "stroke-width": 1.7,
    "aria-hidden": "true",
  }).outerHTML;
}

export function sprite(names) {
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" style="display:none">' +
    names
      .map(
        (name) =>
          '<symbol id="gw-' +
          name +
          '" viewBox="0 0 24 24"><g fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
          createElement(icons[name]).innerHTML +
          "</g></symbol>",
      )
      .join("") +
    "</svg>"
  );
}

export function button(action, name, title) {
  return (
    '<button type="button" data-act="' +
    action +
    '" title="' +
    title +
    '" aria-label="' +
    title +
    '">' +
    icon(name) +
    "</button>"
  );
}

export function escape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function date(time, full = false, compact = false) {
  const d = new Date(time * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const day = d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  const clock = pad(d.getHours()) + ":" + pad(d.getMinutes());
  if (full) return day + " " + clock;
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return clock;
  if (!compact) return day;
  return day.slice(d.getFullYear() === today.getFullYear() ? 5 : 2);
}

export function syncCount(count) {
  return count > 99 ? "99+" : count ? String(count) : "";
}

export function stats(file) {
  return file.binary
    ? "二进制"
    : `<span class="gw-plus">+${file.added}</span> <span class="gw-minus">−${file.removed}</span>`;
}

export function badge(ref) {
  const label = ref.name;
  return (
    '<span class="gw-badge" data-kind="' +
    ref.kind +
    '" title="' +
    escape(label) +
    '">' +
    icon(ref.kind === "tags" ? "Tag" : "GitBranch", 12) +
    "<span>" +
    escape(label) +
    "</span></span>"
  );
}

export function setTip(button, label) {
  button.dataset.tip = label;
  button.setAttribute("aria-label", label);
}

function tool(id, name, label, rail = false) {
  return `<button type="button" data-act="${id}" data-tip="${label}"${rail ? ' data-tip-side="right"' : ""} aria-label="${label}">${icon(name, 16)}</button>`;
}

function treeTools(prefix = "") {
  return tool(prefix + "expand-all", "ChevronsUpDown", "全部展开") +
    tool(prefix + "collapse-all", "ChevronsDownUp", "全部折叠") +
    tool(prefix + "view", "FolderTree", "按目录分组");
}

export function layout() {
  const separator = '<span class="gw-tools-sep" aria-hidden="true"></span>';
  return `
    <div class="gw-tip" popover="manual" role="tooltip"></div>
    <div class="gw-grip" title="拖动调整高度"></div>
    <header class="gw-bar" tabindex="-1">
      <div class="gw-bar-start">
        <span class="gw-brand-label">${icon("GitBranch", 16)} Git</span>
        <div class="gw-remote-info">
          <strong>${icon("Cloud", 15)}远程工作区</strong>
        </div>
        <button class="gw-tab" data-act="history" aria-pressed="true">提交历史</button>
        <button class="gw-tab" data-act="changes" aria-pressed="false">本地变更<small class="gw-number"></small></button>
        <select class="gw-workspace" aria-label="切换群聊工作目录" hidden></select>
        <strong class="gw-repo"></strong>
        <div class="gw-sync" hidden>
          <button data-act="branches" title="切换分支与同步">${icon("GitBranch", 14)}<span class="gw-head"></span>${icon("ChevronDown", 12)}</button>
          <button data-act="behind" hidden></button>
          <button data-act="ahead" hidden></button>
          <span class="gw-busy" role="status" hidden></span>
        </div>
      </div>
      ${button("fold", "ChevronsDown", "收起工作台")}
      <div class="gr-bar">
        ${button("back", "ArrowLeft", "后退 (Alt+←)")}${button("forward", "ArrowRight", "前进 (Alt+→)")}
        ${button("tree", "PanelLeft", "显示或隐藏文件树")}
        <strong class="gr-title"></strong><span class="gr-context"></span>
        <span class="gw-push"></span>
        ${button("previous", "ChevronLeft", "上一个文件")}<span class="gr-index"></span>${button("next", "ChevronRight", "下一个文件")}
        ${button("close", "X", "退出差异查看 (Esc)")}
      </div>
      <span class="gw-push"></span>
      ${button("left", "PanelLeft", "分支树")}${button("right", "PanelRight", "文件与详情")}
      ${button("refresh", "RefreshCw", "刷新仓库")}${button("maximize", "Maximize2", "最大化")}
      ${button("tree-options", "Settings2", "工作台设置")}
    </header>
    <div class="gw-merge-banner" hidden>
      <strong></strong><span></span>
      <button data-act="merge-continue">继续 AI 合并</button>
      <button data-act="merge-abort">中止合并</button>
    </div>
    <div class="gw-menu" popover="auto" role="menu"></div>
    <dialog class="gw-command" aria-labelledby="gw-command-title">
      <form>
        <header class="gw-command-head">
          ${icon("CloudUpload", 21)}
          <div id="gw-command-title"><strong></strong><span></span></div>
          <div class="gw-route"></div>
        </header>
        <div class="gw-command-body"></div>
        <div class="gw-warning" role="alert" hidden></div>
        <footer><button type="button">取消</button><button type="submit"></button></footer>
      </form>
    </dialog>
    <div class="gw-options" popover="auto">
      <label><input type="checkbox" name="compact" checked>紧凑目录</label>
      <label><input type="checkbox" name="showStats" checked>显示增删行数</label>
      <label><input type="checkbox" name="autoFetch">每 20 分钟自动 Fetch</label>
      <label><input type="checkbox" name="turnDiff" checked>在工作台查看 AI 改动</label>
      <label><input type="checkbox" name="autoOpen" checked>自动展开底部面板</label>
      <label><input type="checkbox" name="maximizeTurn">自动最大化 AI 改动</label>
      <hr>
      <button type="button" class="gw-opt-btn" data-act="ai-config">${icon("Sparkles", 14)}AI 提交消息设置…</button>
    </div>
    <div class="gw-status" role="status" hidden></div>
    <div class="gw-main">
    <aside class="gw-rail-bar" aria-label="Git 快捷操作">
      ${tool("rail-left", "ChevronLeft", "收起分支列表", true)}
      <span class="gw-rail-sep"></span>
      ${tool("create", "GitBranchPlus", "新建并切换分支", true)}
      ${tool("fetch", "CloudDownload", "Fetch · 抓取远程更新", true)}
      ${tool("pull", "ArrowDownLeft", "Pull · 仅快进拉取", true)}
      ${tool("rail-refresh", "RefreshCw", "刷新仓库", true)}
      <span class="gw-rail-sep"></span>
      ${tool("delete-branch", "Trash2", "删除本地分支 · 请先在左侧分支树选中本地分支", true)}
      ${tool("locate-head", "Crosshair", "定位到 HEAD 最新提交", true)}
      ${tool("expand-branches", "ChevronsUpDown", "全部展开分支", true)}
      ${tool("collapse-branches", "ChevronsDownUp", "全部折叠分支", true)}
    </aside>
    <div class="gw-body">
      <section class="gw-refs">
        <div class="gw-tools">
          <label>${icon("Search")}<input type="search" placeholder="搜索分支或标签" aria-label="搜索分支或标签"></label>
          ${button("star", "Star", "收藏选中分支")}${button("collapse", "ChevronsDownUp", "折叠分组")}
        </div>
        <div class="gw-quick">
          <button data-act="all">${icon("Layers")}全部分支</button>
          <button data-act="head">${icon("Crosshair")}HEAD</button>
        </div>
        <div class="gw-tree gw-ref-tree"></div>
      </section>
      <div class="gw-gutter gw-first"></div>
      <section class="gw-history">
        <div class="gw-tools">
          <label>${icon("Search")}<input type="search" class="gw-query" placeholder="提交信息或 SHA" aria-label="搜索提交信息或 SHA"></label>
          <button class="gw-scope" data-act="scope"></button>
          <label class="gw-author">${icon("UserRound")}<input type="search" placeholder="作者" aria-label="筛选作者"></label>
        </div>
        <button class="gw-wip" data-act="wip" hidden><span>工作区</span>${icon("CircleDashed", 16)}<b>未提交的更改</b><small></small><em>WIP</em></button>
        <div class="gw-scroll" tabindex="0" role="listbox" aria-label="提交历史">
          <div class="gw-rows"></div><div class="gw-more"></div>
        </div>
      </section>
      <div class="gw-gutter gw-last"></div>
      <section class="gw-side">
        <div class="gw-files">
          <div class="gw-tools"><strong class="gw-total">变更文件</strong><span class="gw-count"></span>
            <span class="gw-push"></span>${tool("diff", "FileDiff", "查看差异 (Enter)")}${tool("path", "Copy", "复制文件路径")}
            ${separator}${treeTools()}
          </div>
          <div class="gw-merge-tabs" hidden></div>
          <div class="gw-tree gw-file-tree"></div>
          <div class="gw-file-info" hidden></div>
        </div>
        <div class="gw-gutter gw-horizontal"></div>
        <div class="gw-details" tabindex="0"></div>
      </section>
    </div>
    <div class="gw-local" hidden>
      <section class="gw-local-list">
        <div class="gw-local-files">
          <div class="gw-tools">
            ${tool("local-refresh", "RefreshCw", "刷新状态")}${tool("local-rollback", "Undo2", "回滚更改…")}
            ${separator}${treeTools("local-")}${tool("local-search-toggle", "Search", "搜索变更文件")}
          </div>
          <div class="gw-tools gw-local-search" hidden>
            <label><input type="search" placeholder="搜索变更文件" aria-label="搜索变更文件"></label>
            ${tool("local-search-close", "X", "清空并关闭搜索")}
          </div>
          <div class="gw-tree gw-local-tree" role="tree" aria-label="本地变更"></div>
          <div class="gw-local-foot" hidden>
            <span class="gw-foot-hint"></span>
            <span class="gw-push"></span><button data-act="older" hidden>${icon("ChevronLeft")}</button>
            <span class="gw-page"></span><button data-act="newer" hidden>${icon("ChevronRight")}</button>
          </div>
        </div>
        <div class="gw-gutter gw-horizontal gw-commit-grip" role="separator" tabindex="0" aria-orientation="horizontal" aria-label="调整提交区高度" title="拖动调整提交区高度"></div>
        <div class="gw-commit">
          <div class="gw-commit-bar">
            <label class="gw-amend" title="修改上一次本地未推送提交 (Amend)">
              <input type="checkbox" data-act="amend"><span>修改</span>
            </label>
            ${button("commit-history", "History", "最近提交消息")}
            ${button("commit-ai", "Sparkles", "AI 生成提交消息（右键配置接口）")}
            <span class="gw-push"></span>
            <span class="gw-subject-len" hidden></span>
            <span class="gw-commit-stat"></span>
          </div>
          <textarea class="gw-commit-msg" rows="3" placeholder="提交消息 (Ctrl+Enter 提交)" aria-label="提交消息"></textarea>
          <div class="gw-blank-hint" hidden>
            <span>建议在标题和正文之间空一行</span>
            <button type="button" data-act="insert-blank">插入空行</button>
          </div>
          <div class="gw-commit-actions">
            <button type="button" class="gw-btn-primary" data-act="commit">提交</button>
            <button type="button" data-act="commit-push">提交并推送…</button>
          </div>
        </div>
      </section>
      <div class="gw-gutter gw-local-grip" role="separator" tabindex="0" aria-orientation="vertical" aria-label="调整文件列表宽度" title="拖动调整文件列表宽度"></div>
      <section class="gw-preview" aria-label="本地变更预览"></section>
    </div>
    </div>
    <section class="gr-review" tabindex="-1" aria-label="Git 文件差异">
      <div class="gr-list">
        <div class="gr-heading">${icon("FolderTree")}<strong>变更文件</strong><span></span></div>
        <div class="gw-tree gr-tree"></div>
      </div>
      <div class="gw-gutter gr-grip" tabindex="0" role="separator" aria-label="调整文件树宽度" aria-orientation="vertical"></div>
      <div class="gr-view"></div>
    </section>
    <div class="gw-notice" role="status" hidden></div>`;
}
