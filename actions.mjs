import { escape, icon, stats, syncCount, setTip } from "./ui.mjs";
import { chooseMember, dispatchPromptToAi, mergePrompt } from "./ai-dispatch.mjs";

const names = {
  switch: "切换分支",
  create: "新建分支",
  "delete-branch": "删除本地分支",
  fetch: "抓取远程更新",
  pull: "拉取更新",
  push: "推送提交",
  "cherry-pick": "Cherry-Pick",
  undo: "撤销提交",
  revert: "反向提交",
  drop: "删除提交",
  commit: "提交更改",
  rollback: "回滚更改",
  "merge-abort": "中止合并",
  merge: "派发合并",
};
const glyphs = {
  switch: "GitBranch",
  create: "GitBranchPlus",
  fetch: "CloudDownload",
  pull: "ArrowDownLeft",
  push: "ArrowUpRight",
};

export function setupSync(api, find, action, session, onComplete, notify, filter, onDialogClose, onBusyChange) {
  const bar = find(".gw-sync");
  const menu = find(".gw-menu");
  const dialog = find(".gw-command");
  const form = dialog.querySelector("form");
  const line = find(".gw-route");
  const body = find(".gw-command-body");
  const confirm = form.querySelector('[type="submit"]');
  const cancel = form.querySelector('[type="button"]');
  const warning = find(".gw-warning");
  const busy = find(".gw-busy");
  const banner = find(".gw-merge-banner");
  let dispatch;
  let repo,
    pending,
    menuRequest,
    menuCleanup,
    revision = 0;
  const active = (target = repo) =>
    target.refs.find((r) => r.kind === "heads" && r.name === target.branch);
  const invokeWith = (target, method, params) =>
    api.backend.invoke(method, {
      cwd: target.root,
      head: target.head,
      branch: target.branch,
      ...params,
    });

  function isPushDisabled() {
    const { branch, head, remotes, upstream } = repo;
    return !!pending || !branch || !head || !remotes.length || (!!upstream && !upstream.sha);
  }

  function render() {
    bar.hidden = !repo;
    banner.hidden = repo?.inProgress !== "merge";
    if (!banner.hidden) {
      const { head, message, conflicts } = repo.mergeInfo;
      const summary = banner.querySelector("span");
      summary.title = summary.textContent = [head, message].filter(Boolean).join(" · ");
      banner.querySelector("strong").textContent = "合并中 · 剩余 " + conflicts + " 个冲突";
      action("merge-continue").disabled = !!pending || !head || !repo.branch || session()?.isRemote;
      action("merge-abort").disabled = !!pending;
    }
    onBusyChange?.();
    if (!repo) return;
    const { upstream, remotes, head } = repo;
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
    action("refresh").disabled = action("rail-refresh").disabled = !!pending;
    action("create").disabled = !!pending || !head;
    action("fetch").disabled = !!pending || !remotes.length;
    action("pull").disabled = !!pending || !upstream?.sha;
    setTip(action("create"), head ? "新建并切换分支" : "新建并切换分支 · 当前仓库尚无提交");
    setTip(action("fetch"), remotes.length ? "Fetch · 抓取远程更新" : "Fetch · 未配置远程仓库");
    setTip(action("pull"), upstream?.sha ? "Pull · 仅快进拉取 " + upstream.name
      : upstream ? "Pull · 找不到上游 " + upstream.name : "Pull · 请先发布分支或设置上游");
    busy.hidden = !pending;
    busy.textContent = pending ? names[pending] + "…" : "";
  }

  function closeMenu() {
    menuRequest?.abort();
    menuRequest = null;
    if (menu.matches(":popover-open")) menu.hidePopover();
  }
  api.track(closeMenu);
  menu.onbeforetoggle = (event) => {
    if (event.newState === "closed") {
      menuCleanup?.();
      menuCleanup = null;
    }
  };
  menu.onkeydown = (event) => {
    const items = [...menu.querySelectorAll("button:enabled")];
    if (!items.length) return;
    const i = items.indexOf(event.target);
    const next = { ArrowDown: i + 1, ArrowUp: i < 0 ? -1 : i - 1, Home: 0, End: -1 }[event.key];
    if (typeof next !== "number") return;
    event.preventDefault();
    items[(next + items.length) % items.length].focus();
  };

  function openMenu(x, y, items, title, above = false) {
    menu.replaceChildren();
    if (title) {
      const head = document.createElement("div");
      head.className = "gw-menu-head";
      head.title = title;
      head.innerHTML = "<span>" + escape(title) + "</span>";
      menu.append(head);
    }
    for (const item of items) {
      if (!item) {
        menu.append(document.createElement("hr"));
        continue;
      }
      const [glyph, label, click, capability, danger] = item;
      const b = document.createElement("button");
      b.role = "menuitem";
      b.disabled = capability?.enabled === false;
      if (danger) b.dataset.danger = "true";
      const reason = capability?.reason;
      b.title = reason || label;
      b.innerHTML = icon(glyph, 14) + "<span>" + escape(label) +
        (reason ? "<small>" + escape(reason) + "</small>" : "") + "</span>";
      b.onclick = () => {
        menu.hidePopover();
        click();
      };
      menu.append(b);
    }
    menu.showPopover();
    const targetTop = above ? y - menu.offsetHeight : y;
    menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 6)) + "px";
    menu.style.top = Math.max(4, Math.min(targetTop, innerHeight - menu.offsetHeight - 6)) + "px";
    menu.querySelector("button:enabled")?.focus();
  }

  function pop(x, y, ref) {
    if (!repo || pending) return;
    closeMenu();
    const items = [];
    function add(op, label, disabled) {
      items.push([glyphs[op], label, () => open(op, ref), { enabled: !disabled }]);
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
    if (!ref || ref !== active()) {
      const reason = session()?.isRemote ? "仅支持本地会话或群聊"
        : !repo.branch ? "游离 HEAD，请先切换分支"
        : !repo.head ? "当前分支还没有提交"
        : repo.inProgress ? "请先完成或中止进行中的 Git 操作" : "";
      items.push(["GitMerge", "AI 合并到当前分支…", () => openMerge(ref), { enabled: !reason, reason }]);
    }
    if (!ref || ref === active()) {
      for (const op of ["fetch", "pull"]) add(op, names[op], action(op).disabled);
      add("push", repo.upstream ? names.push : "发布分支…", isPushDisabled());
    }
    if (ref?.kind === "heads") {
      const isCurrent = ref === active();
      const cap = isCurrent
        ? { enabled: false, reason: "当前分支" }
        : ref.worktree
          ? { enabled: false, reason: "其他工作树使用中" }
          : { enabled: true };
      items.push(null, ["Trash2", "删除本地分支…", () => openDeleteBranch(ref, repo), cap, true]);
    }
    openMenu(x, y, items, ref?.name || repo.branch || "HEAD");
  }

  async function sendMerge(target, ref, member, dirty) {
    pending = "merge";
    render();
    dialog.close();
    dispatch = new AbortController();
    const signal = AbortSignal.any([dispatch.signal, api.signal]);
    const result = await dispatchPromptToAi({
      session: session(), text: mergePrompt(target, ref, dirty), targetMemberId: member?.memberId, targetMember: member, signal,
    });
    if (signal.aborted) return;
    dispatch = null;
    pending = null;
    render();
    if (result.mode === "sent") {
      const name = member?.displayName || member?.handle || "AI";
      notify("已派发给 " + name + " 执行合并" + (result.queued ? "（已排队）" : ""));
      onComplete("merge", { source: ref?.sha ?? target.mergeInfo.head });
    } else if (result.mode === "unawakened") {
      notify(result.error);
      onDialogClose();
    } else {
      const fallback = result.mode === "composer" ? "，已填入输入框"
        : result.mode === "clipboard" ? "，已复制到剪贴板" : "";
      notify("派发失败（" + result.error + "）" + fallback);
      onDialogClose();
    }
  }

  function openMerge(ref, resume = false) {
    const target = repo;
    const chat = session();
    const valid = show(resume ? "继续合并" : "合并到当前分支", resume ? "继续 AI 合并" : "开始 AI 合并");
    if (!ref && !resume) {
      const current = active(target);
      const options = target.refs.filter((r) => r.kind !== "tags" && r !== current);
      const source = document.createElement("select");
      source.setAttribute("aria-label", "来源分支");
      for (const r of options)
        source.add(new Option((r.kind === "heads" ? "本地 · " : "远程 · ") + r.name));
      body.append(source);
      if (!options.length) {
        confirm.disabled = true;
        return message("没有可合并的分支。");
      }
      ref = options[0];
      source.onchange = () => {
        ref = options[source.selectedIndex];
        preview();
      };
    }
    const members = document.createElement("select");
    if (chat.kind === "group") {
      const label = document.createElement("label");
      label.textContent = "执行成员";
      members.setAttribute("aria-label", label.textContent);
      for (const m of chat.members.toSorted((a, b) => b.matchesCwd - a.matchesCwd)) {
        const name = m.displayName || m.handle || m.memberId;
        members.add(new Option(name + (m.matchesCwd ? "" : "（其他目录）"), m.memberId));
      }
      members.value = chooseMember(chat)?.memberId ?? "";
      members.disabled = !chat.members.length;
      members.onchange = () => preview();
      label.append(members);
      body.append(label);
    }
    const summary = document.createElement("p");
    const list = document.createElement("div");
    list.className = "gw-merge-commits";
    body.append(summary, list);
    if (chat.running) {
      const hint = document.createElement("p");
      hint.textContent = "当前 Agent 正在运行，派发后将自动排队，并在执行前重新核对分支与工作区。";
      body.append(hint);
    }
    let request = 0;
    async function preview(submit = false) {
      const id = ++request;
      confirm.disabled = true;
      message("");
      line.textContent = (ref?.name ?? target.mergeInfo.head) + " → " + target.branch;
      try {
        let dirty;
        if (!resume) {
          summary.textContent = "正在检查分支与工作区…";
          list.replaceChildren();
          const data = await invokeWith(target, "mergePreview", { ref: ref.name, kind: ref.kind, sha: ref.sha });
          if (!valid() || id !== request) return;
          summary.textContent = "";
          if (data.blocked || data.alreadyMerged) return message(data.blocked || "当前分支已包含全部来源提交。");
          dirty = data.dirty;
          summary.textContent = "待合并 " + data.incomingCount + " 个提交" +
            (data.incomingCount > 20 ? "（最近 20 条）" : "") +
            (data.fastForward ? " · 可快进，交由 AI 执行合并与验证" : " · 当前分支独有 " + data.localCount + " 个提交");
          list.innerHTML = data.commits.map((c) =>
            "<div><code>" + c.sha.slice(0, 9) + "</code> " + escape(c.subject) + "</div>").join("");
        } else {
          summary.textContent = "保留当前进度，继续解决冲突、验证并完成本地合并提交。";
        }
        const member = session().members?.find((m) => m.memberId === members.value);
        if (chat.kind === "group" && !member)
          return message(members.disabled ? "当前群聊没有可用的本地执行成员。" : "请选择可访问当前工作目录的本地执行成员。");
        const notes = [];
        if (dirty && (dirty.trackedCount || dirty.untrackedCount)) {
          const parts = [];
          if (dirty.trackedCount)
            parts.push((dirty.staged ? "含已暂存的 " : "") + dirty.trackedCount + " 个未提交改动");
          if (dirty.untrackedCount) parts.push(dirty.untrackedCount + " 个未跟踪文件");
          notes.push("工作区存在 " + parts.join("、") + "，AI 将保留这些改动，如有重叠或已暂存内容会自动先 stash 并在合并后恢复。");
        }
        if (member && !member.matchesCwd) notes.push("成员的工作目录不同，AI 将先核对目标仓库和访问权限。");
        if (notes.length) message(notes.join(" "));
        if (submit) return sendMerge(target, ref, member, dirty);
        confirm.disabled = false;
      } catch (error) {
        if (valid() && id === request) {
          summary.textContent = "";
          message(error.message);
        }
      }
    }
    form.onsubmit = (e) => {
      e.preventDefault();
      if (valid() && !confirm.disabled && !pending) preview(true);
    };
    preview();
  }

  action("merge-continue").onclick = () => {
    if (session().kind === "group") openMerge(null, true);
    else sendMerge(repo);
  };
  action("merge-abort").onclick = async () => {
    const target = repo;
    if (await confirmAction({
      title: "中止合并", route: target.mergeInfo.head + " → " + target.branch, danger: true,
      text: "将执行 git merge --abort，丢弃本次冲突解决进度。请确保 Agent 已停止操作仓库。", button: "中止合并",
    })) run({ op: "merge-abort", mergeHead: target.mergeInfo.head }, target);
  };

  function openDeleteBranch(ref, targetRepo = repo) {
    if (pending || !targetRepo || !ref || ref.kind !== "heads" || ref.name === targetRepo.branch || ref.worktree) return;
    const valid = show("删除本地分支", "确认删除", targetRepo, true);
    line.textContent = ref.name + " · " + ref.sha.slice(0, 9);
    const p = document.createElement("p");
    p.textContent = "将删除本地分支「" + ref.name + "」，不会删除远程分支。默认仅允许删除已合并的分支。";
    const label = document.createElement("label");
    label.className = "gw-command-check";
    const forceBox = document.createElement("input");
    forceBox.type = "checkbox";
    const span = document.createElement("span");
    span.textContent = "强制删除（即使包含未合并提交，-D）";
    label.append(forceBox, span);
    body.append(p, label);
    if (session()?.running)
      message("当前会话的 Agent 正在运行，建议等任务结束后再删除分支。");

    form.onsubmit = (e) => {
      e.preventDefault();
      if (!valid() || confirm.disabled || pending) return;
      run(
        { op: "delete-branch", ref: ref.name, sha: ref.sha, force: forceBox.checked },
        targetRepo,
      );
    };
  }

  function message(text) {
    warning.hidden = !text;
    warning.textContent = text;
  }

  function show(title, button, targetRepo = repo, danger = false) {
    const token = ++revision;
    if (danger) dialog.dataset.danger = "true";
    else delete dialog.dataset.danger;
    find("#gw-command-title strong").textContent = title;
    find("#gw-command-title span").textContent = targetRepo.name;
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

  async function run(params, targetRepo = repo) {
    const current = targetRepo;
    pending = params.op;
    render();
    if (dialog.open) dialog.close();
    let id, error, result;
    try {
      id = await invokeWith(current, "operate", params);
      if (!id) return queueMicrotask(onDialogClose);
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
      render();
    }
    if (api.signal.aborted) return false;
    if (repo?.root !== current.root) {
      if (error && !params.silent) notify(current.name + "：" + error);
      onDialogClose();
      return false;
    }
    if (params.silent) {
      if (error) console.warn("[git-workbench] 自动 Fetch 失败", error);
      await onComplete(id && params.op);
      return !error;
    }
    if (error) {
      show(names[params.op] + "失败", "", current);
      message(error);
    } else notify(result);
    await onComplete(id && params.op, { error });
    return !error;
  }

  function confirmAction({ title, route = "", text, button, danger = false }) {
    return new Promise((resolve) => {
      if (!repo || pending) return resolve(false);
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const valid = show(title, button, repo, danger);
      if (route) line.textContent = route;
      const p = document.createElement("p");
      p.textContent = text;
      body.append(p);
      const onClose = () => done(false);
      dialog.addEventListener("close", onClose, { once: true });
      form.onsubmit = (e) => {
        e.preventDefault();
        if (!valid() || confirm.disabled || pending) return;
        dialog.removeEventListener("close", onClose);
        dialog.close();
        done(true);
      };
    });
  }

  function openAiConfig(prefs, save, onSaved) {
    if (pending) return;
    const valid = show("AI 提交消息设置", "保存", { name: "全局配置" });
    const cur = prefs.ai ?? {};
    const box = document.createElement("div");
    box.className = "gw-ai-form";
    box.innerHTML = `
      <p class="gw-ai-tip">配置 OpenAI 兼容接口后，点击 ✨ 可直接生成并回填提交消息；未配置时自动降级，将提示词填入当前对话框。</p>
      <label><span>API Base URL</span>
        <input type="url" name="baseUrl" autocomplete="off" placeholder="https://api.deepseek.com/v1 或 http://127.0.0.1:11434/v1">
      </label>
      <label><span>模型名称（Model）</span>
        <input type="text" name="model" autocomplete="off" placeholder="deepseek-chat / gpt-4o-mini / qwen2.5-coder:3b">
      </label>
      <label><span>API Key</span>
        <input type="password" name="apiKey" autocomplete="off" placeholder="云端接口必填；本机 Ollama 可留空">
      </label>
      <label><span>额外风格提示（可选）</span>
        <textarea name="prompt" rows="2" placeholder="留空默认使用中文 Conventional Commits；可填自定义前缀或语言要求"></textarea>
      </label>
      <div class="gw-ai-tools">
        <button type="button" class="gw-ai-clear">清空配置（使用对话框降级）</button>
      </div>`;
    const baseInput = box.querySelector('[name="baseUrl"]');
    const modelInput = box.querySelector('[name="model"]');
    const keyInput = box.querySelector('[name="apiKey"]');
    const promptInput = box.querySelector('[name="prompt"]');
    baseInput.value = cur.baseUrl ?? "";
    modelInput.value = cur.model ?? "";
    keyInput.value = cur.apiKey ?? "";
    promptInput.value = cur.prompt ?? "";
    body.append(box);
    baseInput.focus();

    const clearBtn = box.querySelector(".gw-ai-clear");
    clearBtn.hidden = !prefs.ai;
    clearBtn.onclick = () => {
      if (!valid()) return;
      delete prefs.ai;
      save();
      dialog.close();
      onSaved?.();
      notify("已清空 AI 接口配置，将自动降级为对话框提示");
    };

    form.onsubmit = (e) => {
      e.preventDefault();
      if (!valid()) return;
      const baseUrl = baseInput.value.trim();
      const model = modelInput.value.trim();
      const apiKey = keyInput.value.trim();
      const prompt = promptInput.value.trim();
      if (!baseUrl && !model && !apiKey && !prompt) {
        delete prefs.ai;
        save();
        dialog.close();
        onSaved?.();
        notify("已清空 AI 接口配置，将自动降级为对话框提示");
        return;
      }
      let parsed;
      try {
        parsed = new URL(baseUrl);
      } catch {
        return message("请填写有效的 API Base URL（需包含 http:// 或 https://）。");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
        return message("API Base URL 仅支持 http 或 https 协议。");
      if (!model) return message("请填写模型名称（Model）。");
      const local =
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "::1" ||
        parsed.hostname === "[::1]";
      if (!apiKey && !local) return message("非本机模型地址需要填写 API Key。");
      prefs.ai = { baseUrl, model, ...(apiKey ? { apiKey } : {}), ...(prompt ? { prompt } : {}) };
      save();
      dialog.close();
      onSaved?.();
      notify("已保存 AI 提交消息配置 · " + model);
    };
  }

  function runCommitAction(op, commit, capability, targetRepo) {
    const danger = op === "drop";
    if (!danger && !session()?.running) {
      run({ op, sha: commit.sha }, targetRepo);
      return;
    }
    const valid = show(names[op], danger ? "确认删除" : "继续执行", targetRepo, danger);
    line.textContent = commit.sha.slice(0, 9) + " · " + commit.subject;
    const p = document.createElement("p");
    p.textContent = danger
      ? capability.subsequentCount > 0
        ? "将永久删除此提交及其改动，并重放后续 " +
          capability.subsequentCount +
          " 个提交（提交 ID 会改变）。"
        : "将从当前分支永久删除此提交及其改动，不会保留到工作区。"
      : "当前会话的 Agent 正在运行，确认继续执行「" + names[op] + "」吗？";
    body.append(p);
    if (danger && session()?.running)
      message("当前会话的 Agent 正在运行，建议等任务结束后再更改提交历史。");

    form.onsubmit = (e) => {
      e.preventDefault();
      if (!valid() || confirm.disabled || pending) return;
      run({ op, sha: commit.sha }, targetRepo);
    };
  }

  async function openCommitMenu(x, y, commit, setContext) {
    const target = repo;
    const copy = async () => {
      try {
        await navigator.clipboard.writeText(commit.sha);
        notify("已复制完整 SHA · " + commit.sha.slice(0, 9));
      } catch (error) {
        notify("复制失败：" + error.message);
      }
    };
    const items = [["Copy", "复制完整 SHA", copy]];
    closeMenu();
    const request = new AbortController();
    menuRequest = request;
    const { signal } = request;
    document.addEventListener("pointerdown", closeMenu, { capture: true, signal });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeMenu();
    }, { capture: true, signal });
    try {
      const info = await invokeWith(target, "commitActions", { sha: commit.sha });
      if (signal.aborted || api.signal.aborted) return;
      const { actions } = info;
      const start = { ...info.commit, kind: "commit", name: commit.sha.slice(0, 9) };
      items.push(["GitBranchPlus", "从此提交新建分支…", () => open("create", start, target), actions.create]);
      for (const [op, glyph, label, cap] of [
        ["cherry-pick", "Cherry", "Cherry-Pick", actions.cherryPick],
        ["undo", "Undo2", "Undo Commit", actions.undo],
        ["revert", "RotateCcw", "Revert Commit", actions.revert],
        ["drop", "Trash2", "Drop Commit…", actions.drop],
      ]) {
        if (op === "cherry-pick" || op === "undo") items.push(null);
        items.push([glyph, label, () => runCommitAction(op, info.commit, cap, target), cap, op === "drop"]);
      }
      openMenu(x, y, items);
      setContext(commit.sha);
      menuCleanup = () => setContext(null);
    } catch (error) {
      if (!signal.aborted && !api.signal.aborted) notify("读取提交操作状态失败：" + error.message);
    } finally {
      request.abort();
      if (menuRequest === request) menuRequest = null;
    }
  }

  function open(op, ref, targetRepo = repo) {
    if (op === "fetch") return run({ op }, targetRepo);
    const { branch, upstream, refs, remotes } = targetRepo;
    const params = {
      op,
      remote: upstream?.remote ?? null,
      target: upstream?.target || "refs/heads/" + branch,
      tracked: !!upstream,
    };
    const publish = op === "push" && !upstream;
    const fromCommit = op === "create" && ref?.kind === "commit";
    const ok = {
      switch: "切换",
      create: "创建并切换",
      pull: "快进拉取",
      push: publish ? "发布分支" : "推送",
    };
    const title = publish ? "发布分支" : fromCommit ? "从此提交新建分支" : names[op];
    const valid = show(title, ok[op], targetRepo);
    const moves = op === "switch" || op === "create" || op === "pull";
    const warn = () =>
      moves && session()?.running ? "当前会话的 Agent 正在运行，建议等任务结束后再更改工作区。" : "";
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
          ? "起点 · " +
            (fromCommit ? ref.name + " · " + ref.subject : ref?.name || branch || targetRepo.head.slice(0, 9))
          : (branch || "HEAD") + " → " + ref.name;
      if (ref) Object.assign(params, { kind: ref.kind, ref: ref.name, sha: ref.sha });
    }
    if (op === "switch" || op === "create") {
      if (op === "switch" && !ref) {
        const list = document.createElement("select");
        list.setAttribute("aria-label", "目标分支");
        const current = active(targetRepo);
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
          const data = await invokeWith(targetRepo, "preview", params);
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
                const details = await invokeWith(targetRepo, "commit", { sha: commit.sha });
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
      run(params, targetRepo);
    };
  }
  cancel.onclick = () => dialog.close();
  dialog.addEventListener("close", () => {
    delete dialog.dataset.danger;
    if (!dialog.open && body.querySelector(".gw-rollback")) {
      body.replaceChildren();
      form.onsubmit = null;
    }
    onDialogClose?.();
  });
  action("branches").onclick = () => {
    const rect = action("branches").getBoundingClientRect();
    pop(rect.left, rect.bottom + 3);
  };
  for (const op of ["create", "fetch", "pull"]) action(op).onclick = () => open(op);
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
    openCommitMenu,
    openAiConfig,
    openDeleteBranch,
    openMenu(x, y, items, title, above) {
      if (!repo || pending) return;
      closeMenu();
      openMenu(x, y, items, title, above);
    },
    confirmAction,
    openRollback(mount, summary) {
      if (!repo || pending || dialog.open) return;
      const target = repo;
      const valid = show("回滚更改", "回滚 0 个文件", target, true);
      const content = document.createElement("div");
      content.className = "gw-rollback";
      body.append(content);
      const selection = mount(content, confirm, valid);
      form.onsubmit = async (event) => {
        event.preventDefault();
        if (!valid() || pending || confirm.disabled) return;
        const params = selection();
        pending = "rollback";
        render();
        dialog.close();
        try {
          const result = await invokeWith(target, "rollback", params);
          notify("已回滚：" + summary(result));
        } catch (error) {
          notify("回滚失败：" + error.message);
        } finally {
          pending = null;
          render();
          await onComplete("rollback");
        }
      };
    },
    async commit(params, { pushAfter = false } = {}) {
      const target = repo;
      if (!target || pending) return false;
      const ok = await run({ op: "commit", ...params }, target);
      if (ok && pushAfter && repo?.root === target.root && repo.branch && repo.remotes.length) {
        open("push", null, repo);
      }
      return ok;
    },
    runSilentFetch() {
      if (repo && !pending && !dialog.open && !menuRequest && !menu.matches(":popover-open"))
        return run({ op: "fetch", silent: true });
    },
    isBusy: () => !!pending,
    isDialogOpen: () => dialog.open,
    updateRepo(next) {
      closeMenu();
      repo = next;
      render();
    },
    reset(next) {
      if (dispatch) {
        dispatch.abort();
        dispatch = pending = null;
      }
      closeMenu();
      if (dialog.open) dialog.close();
      repo = next;
      render();
    },
  };
}
