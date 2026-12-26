import { escape, icon, stats, syncCount } from "./ui.mjs";

const names = {
  switch: "切换分支",
  create: "新建分支",
  fetch: "抓取远程更新",
  pull: "拉取更新",
  push: "推送提交",
};
const glyphs = {
  switch: "GitBranch",
  create: "GitBranchPlus",
  fetch: "CloudDownload",
  pull: "ArrowDown",
  push: "ArrowUp",
};

export function setupSync(api, find, action, session, inspect, notify, filter) {
  const bar = find(".gw-sync");
  const menu = find(".gw-branch-menu");
  const dialog = find(".gw-command");
  const form = dialog.querySelector("form");
  const line = find(".gw-route");
  const body = find(".gw-command-body");
  const confirm = form.querySelector('[type="submit"]');
  const cancel = form.querySelector('[type="button"]');
  const warning = find(".gw-warning");
  const busy = find(".gw-busy");
  let repo,
    pending,
    revision = 0;
  const active = () => repo.refs.find((r) => r.kind === "heads" && r.name === repo.branch);
  const invoke = (method, params) =>
    api.backend.invoke(method, { cwd: repo.root, head: repo.head, branch: repo.branch, ...params });

  function render() {
    bar.hidden = !repo;
    if (!repo) return;
    const { upstream, remotes, branch, head } = repo;
    for (const kind of ["ahead", "behind"]) {
      const count = upstream?.[kind];
      const b = action(kind);
      b.hidden = !count;
      if (!count) continue;
      b.textContent = syncCount(count);
      const direction = kind === "ahead" ? "待推送至 " : "待拉取自 ";
      b.title = count + " 个提交" + direction + upstream.name + " · 点击筛选提交";
      b.setAttribute("aria-label", b.title);
      b.onclick = () => filter(kind);
    }
    action("branches").disabled = !!pending;
    action("refresh").disabled = !!pending;
    action("create").disabled = !!pending || !head;
    action("fetch").disabled = !!pending || !remotes.length;
    action("pull").disabled = !!pending || !upstream?.sha;
    action("push").disabled =
      !!pending || !branch || !head || !remotes.length || (!!upstream && !upstream.sha);
    action("push").querySelector("span").textContent = upstream ? "Push" : "发布分支";
    action("pull").title = upstream ? "仅快进拉取 · " + upstream.name : "请先发布分支或设置上游";
    action("push").title = upstream ? "预览并推送至 " + upstream.name : "发布当前分支";
    busy.hidden = !pending;
    busy.textContent = pending ? names[pending] + "…" : "";
  }

  function pop(x, y, ref) {
    if (!repo || pending) return;
    menu.replaceChildren();
    const title = document.createElement("strong");
    title.textContent = ref?.name || repo.branch || "HEAD";
    title.title = title.textContent;
    menu.append(title);
    function add(op, label, disabled) {
      const b = document.createElement("button");
      b.innerHTML = icon(glyphs[op]) + escape(label);
      b.disabled = disabled;
      b.onclick = () => {
        menu.hidePopover();
        open(op, ref);
      };
      menu.append(b);
    }
    if (ref !== active() || !ref) {
      add(
        "switch",
        ref?.worktree
          ? "已在其他工作树中使用"
          : ref?.kind === "remotes"
            ? "检出为本地跟踪分支…"
            : "切换分支…",
        !!ref?.worktree || !repo.head,
      );
    }
    add("create", ref ? "从此分支新建…" : "新建分支…", action("create").disabled);
    if (!ref || ref === active()) {
      for (const op of ["fetch", "pull", "push"])
        add(op, op === "push" && !repo.upstream ? "发布分支…" : names[op], action(op).disabled);
    }
    menu.showPopover();
    menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top = Math.max(4, Math.min(y, innerHeight - menu.offsetHeight - 6)) + "px";
  }

  function message(text) {
    warning.hidden = !text;
    warning.textContent = text;
  }
  function show(title, button) {
    const token = ++revision;
    find("#gw-command-title strong").textContent = title;
    find("#gw-command-title span").textContent = repo.name;
    line.replaceChildren();
    body.replaceChildren();
    message("");
    confirm.hidden = !button;
    confirm.textContent = button;
    confirm.disabled = false;
    cancel.textContent = button ? "取消" : "关闭";
    form.onsubmit = (e) => e.preventDefault();
    dialog.showModal();
    return () => token === revision && dialog.open && !api.signal.aborted;
  }

  async function run(params) {
    const current = repo;
    pending = params.op;
    render();
    dialog.close();
    let error, result;
    try {
      const id = await invoke("operate", params);
      do {
        await new Promise((r) => setTimeout(r, 400));
        if (api.signal.aborted) return;
        ({ message: result, error } = await api.backend.invoke("progress", {
          cwd: current.root,
          id,
        }));
      } while (!result && !error);
    } catch (e) {
      error = e.message;
    } finally {
      pending = null;
    }
    if (api.signal.aborted) return;
    render();
    if (repo !== current) return;
    if (error) {
      show(names[params.op] + "失败", "");
      message(error);
    } else notify(result);
    await inspect(params.op === "fetch");
  }

  function open(op, ref) {
    if (op === "fetch") return run({ op });
    const { branch, upstream, refs, remotes } = repo;
    const params = {
      op,
      remote: upstream?.remote ?? null,
      target: upstream?.target || "refs/heads/" + branch,
      tracked: !!upstream,
    };
    const publish = op === "push" && !upstream;
    const ok = {
      switch: "切换",
      create: "创建并切换",
      pull: "快进拉取",
      push: publish ? "发布分支" : "推送",
    };
    const valid = show(publish ? "发布分支" : names[op], ok[op]);
    const moves = op === "switch" || op === "create" || op === "pull";
    const warn = () =>
      moves && session().running ? "当前会话的 Agent 正在运行，建议等任务结束后再更改工作区。" : "";
    message(warn());
    const input = document.createElement("input");
    input.placeholder = "本地分支名";
    input.setAttribute("aria-label", input.placeholder);
    input.required = true;
    input.autocomplete = "off";
    function choose(r) {
      ref = r;
      const remote = remotes.find((name) => ref?.name.startsWith(name + "/"));
      const localName = remote ? ref.name.slice(remote.length + 1) : "";
      if (op === "switch" && ref.kind === "remotes") {
        const local = refs.find(
          (item) =>
            item.kind === "heads" &&
            item.name === localName &&
            item.tracking === "refs/remotes/" + ref.name,
        );
        if (local && !local.worktree) ref = local;
      }
      const track = op === "switch" && ref.kind === "remotes";
      input.hidden = op !== "create" && !track;
      input.disabled = input.hidden;
      input.value = track ? localName : "";
      if (track) input.select();
      line.textContent =
        op === "create"
          ? "起点 · " + (ref?.name || branch || repo.head.slice(0, 9))
          : (branch || "HEAD") + " → " + ref.name;
      if (ref) Object.assign(params, { kind: ref.kind, ref: ref.name, sha: ref.sha });
    }
    if (op === "switch" || op === "create") {
      if (op === "switch" && !ref) {
        const list = document.createElement("select");
        list.setAttribute("aria-label", "目标分支");
        const current = active();
        const options = refs.filter((r) => r.kind !== "tags" && r !== current);
        for (const r of options) {
          const item = new Option(
            (r.kind === "heads" ? "本地 · " : "远程 · ") +
              r.name +
              (r.worktree ? "（其他工作树）" : ""),
          );
          item.disabled = !!r.worktree;
          list.add(item);
        }
        const index = options.findIndex((r) => !r.worktree);
        if (index < 0) {
          line.textContent = "没有可切换的分支，请先新建分支或 Fetch。";
          confirm.disabled = true;
          return;
        }
        list.selectedIndex = index;
        list.onchange = () => choose(options[list.selectedIndex]);
        ref = options[index];
        body.append(list);
      }
      body.append(input);
      choose(ref);
      if (!input.hidden) input.focus();
    } else if (op === "pull") {
      line.textContent = upstream.name + " → " + branch;
      body.insertAdjacentHTML("beforeend", "<p>仅允许快进。分支已分叉时会停止，保留本地提交。</p>");
    } else {
      const panel = document.createElement("section");
      const list = document.createElement("div");
      const files = document.createElement("div");
      panel.className = "gw-outgoing";
      panel.append(list, files);
      let request = 0;
      async function preview(remote) {
        const id = ++request;
        params.remote = remote;
        confirm.disabled = true;
        message("");
        const target = remote + "/" + params.target.slice("refs/heads/".length);
        line.innerHTML = `
          <span>${icon("GitBranch", 14)}${escape(branch)}</span>
          →
          <span>${icon("Cloud", 14)}${escape(target)}</span>`;
        list.textContent = "正在读取提交…";
        files.replaceChildren();
        try {
          const data = await invoke("preview", params);
          if (!valid() || id !== request) return;
          params.tip = data.tip;
          confirm.disabled = !!data.tip && !data.total && !publish;
          if (!publish && data.total) confirm.textContent = "推送 " + data.total + " 个提交";
          list.innerHTML = data.total
            ? `<header>待推送 <small>${data.total}</small>${data.total > 100 ? "（最近 100 条）" : ""}</header>`
            : "没有新增提交";
          if (publish)
            message("推送后将跟踪 " + data.name + "。" + (data.tip ? "同名远程分支已存在。" : ""));
          if (data.behind) {
            message(
              data.total
                ? "本地与远端已分叉，请交给 AI 处理。"
                : "本地落后 " + data.behind + " 个提交，请先拉取。",
            );
            confirm.disabled = true;
          }
          let selected;
          for (const commit of data.commits) {
            const b = document.createElement("button");
            b.type = "button";
            b.title = commit.subject;
            b.innerHTML = `<span>${escape(commit.subject)}</span>
              <code>${icon("GitCommitHorizontal", 14)}${commit.sha.slice(0, 7)}</code>`;
            b.onclick = async () => {
              selected?.setAttribute("aria-pressed", "false");
              selected = b;
              b.setAttribute("aria-pressed", "true");
              files.textContent = "读取文件中…";
              try {
                const details = await invoke("commit", { sha: commit.sha });
                if (id !== request || selected !== b) return;
                files.innerHTML = `<header>变更文件 <small>${details.total}</small>
                  <span class="gw-count">${stats(details)}</span></header>`;
                for (const f of details.files) {
                  const item = document.createElement("div");
                  const index = f.path.lastIndexOf("/") + 1;
                  item.title = f.oldPath ? f.oldPath + " → " + f.path : f.path;
                  item.innerHTML = `<b data-status="${f.status}">${f.status}</b>
                    <span>${escape(f.path.slice(index))}<small>${escape(f.path.slice(0, index))}</small></span>
                    <span class="gw-count">${stats(f)}</span>`;
                  files.append(item);
                }
              } catch (e) {
                if (selected === b && id === request) files.textContent = e.message;
              }
            };
            list.append(b);
          }
          list.querySelector("button")?.click();
        } catch (e) {
          if (valid() && id === request) {
            list.textContent = "无法预览";
            message(e.message);
          }
        }
      }
      const remote = upstream?.remote || (remotes.includes("origin") ? "origin" : remotes[0]);
      if (publish && remotes.length > 1) {
        const select = document.createElement("select");
        select.setAttribute("aria-label", "发布到远程仓库");
        for (const name of remotes) select.add(new Option(name, name));
        select.value = remote;
        select.onchange = () => preview(select.value);
        body.append(select);
      }
      body.append(panel);
      preview(remote);
    }
    form.onsubmit = (e) => {
      e.preventDefault();
      if (!valid() || confirm.disabled || pending) return;
      if (warn() && warning.hidden) {
        message(warn());
        return;
      }
      if (input.isConnected && !input.hidden) params.name = input.value.trim();
      run(params);
    };
  }
  cancel.onclick = () => dialog.close();
  action("branches").onclick = () => {
    const rect = action("branches").getBoundingClientRect();
    pop(rect.left, rect.bottom + 3);
  };
  for (const op of ["create", "fetch", "pull", "push"]) action(op).onclick = () => open(op);
  find(".gw-ref-tree").oncontextmenu = (e) => {
    const row = e.composedPath().find((el) => el.dataset?.gwRef);
    if (!repo || !row || row.dataset.gwRef === "tags") return;
    e.preventDefault();
    pop(
      e.clientX,
      e.clientY,
      repo.refs.find((r) => r.kind === row.dataset.gwRef && r.name === row.dataset.gwTitle),
    );
  };
  return {
    reset(next) {
      if (menu.matches(":popover-open")) menu.hidePopover();
      if (dialog.open && !confirm.hidden) dialog.close();
      repo = next;
      render();
    },
  };
}
