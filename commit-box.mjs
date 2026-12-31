const SUBJECT_LIMIT = 50;
const HISTORY_KEY = "git-workbench.commit-history";

function loadLocalHistory() {
  try {
    const parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "[]");
    return Array.isArray(parsed)
      ? parsed.filter((s) => typeof s === "string" && s.trim()).slice(0, 10)
      : [];
  } catch {
    return [];
  }
}

function saveLocalHistory(msg) {
  const trimmed = msg.trim();
  if (!trimmed) return;
  const next = [trimmed, ...loadLocalHistory().filter((s) => s !== trimmed)].slice(0, 10);
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function isAiConfigured(ai) {
  if (!ai || typeof ai.baseUrl !== "string" || typeof ai.model !== "string") return false;
  const base = ai.baseUrl.trim();
  const model = ai.model.trim();
  if (!base || !model) return false;
  let parsed;
  try {
    parsed = new URL(base);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const local =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "::1" ||
    parsed.hostname === "[::1]";
  return local || !!(typeof ai.apiKey === "string" && ai.apiKey.trim());
}

function groupComposerInputs(page) {
  const excluded = ".git-wb, [data-group-queue-editor], [data-group-memory-panel]";
  const action = page.querySelector("[data-group-composer-action]");
  if (!action || action.closest(excluded)) return [];
  for (let area = action.parentElement; area && area !== page; area = area.parentElement) {
    const inputs = [...area.querySelectorAll("textarea")].filter((el) => !el.closest(excluded));
    if (inputs.length) return inputs.length === 1 ? inputs : [];
  }
  return [];
}

function insertIntoChatComposer(text) {
  const page = document.querySelector("[data-group-chat-page]");
  const roots = page ? [page] : [document.querySelector("[data-conversation-session]"), document];
  for (const scope of roots) {
    if (!scope) continue;
    const candidates = page
      ? groupComposerInputs(page)
      : scope.querySelectorAll('textarea:not([disabled]):not([readonly]), [contenteditable="true"]');
    for (const el of candidates) {
      if (
        el.disabled ||
        el.readOnly ||
        el.closest(".git-wb") ||
        el.getClientRects().length === 0 ||
        getComputedStyle(el).visibility === "hidden"
      )
        continue;
      if (el.tagName === "TEXTAREA") {
        const next = el.value.trim() ? el.value.trimEnd() + "\n\n" + text : text;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(el, next);
        else el.value = next;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.focus();
        return true;
      }
      if (el.isContentEditable) {
        el.focus();
        const existing = el.textContent?.trim();
        const chunk = existing ? "\n\n" + text : text;
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        const ok =
          typeof document.execCommand === "function" &&
          document.execCommand("insertText", false, chunk);
        if (!ok) el.textContent = existing ? el.textContent + chunk : text;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return true;
      }
    }
  }
  return false;
}

export function createCommitBox({
  find,
  action,
  invoke,
  notify,
  prefs,
  save,
  getSync,
  getSession,
  getState,
  setBusy,
}) {
  const amendBox = action("amend");
  const historyBtn = action("commit-history");
  const aiBtn = action("commit-ai");
  const subjectLenEl = find(".gw-subject-len");
  const commitStat = find(".gw-commit-stat");
  const msgInput = find(".gw-commit-msg");
  const blankHint = find(".gw-blank-hint");
  const insertBlankBtn = action("insert-blank");
  const commitBtn = action("commit");
  const commitPushBtn = action("commit-push");

  const drafts = new Map();
  let drafting = false,
    draftJob = null,
    draftSeq = 0,
    amendAutoFill = null,
    amendSeq = 0;

  function update() {
    const { repo, busy, counts } = getState();
    const { staged, working, conflict, untracked, untrackedMany } = counts;
    const hasUntracked = untracked > 0 || !!untrackedMany;
    const unstagedTotal = working + untracked;
    const amend = amendBox.checked;
    const rawMsg = msgInput.value;
    const hasMsg = !!rawMsg.trim();
    const lines = rawMsg.split(/\r?\n/);
    const subjectLen = (lines[0] ?? "").length;
    const needsBlank = lines.length >= 2 && (lines[1] ?? "").trim().length > 0;

    amendBox.disabled = !repo || busy || !repo.head || !repo.branch || !!repo.inProgress;
    historyBtn.disabled = !repo || busy;
    const configured = isAiConfigured(prefs.ai);
    const hasDraftSource = amend || staged > 0 || working > 0 || hasUntracked;
    aiBtn.disabled = !repo || (!drafting && (busy || conflict > 0 || !hasDraftSource));
    aiBtn.dataset.loading = drafting ? "true" : "false";
    aiBtn.dataset.configured = configured ? "true" : "false";
    aiBtn.title = drafting
      ? "正在生成提交消息…点击取消"
      : configured
        ? "AI 生成提交消息 · " + prefs.ai.model.trim() + "（右键修改配置）"
        : "AI 生成提交消息（未配置接口将填入对话框，右键可配置）";
    msgInput.disabled = !repo;

    subjectLenEl.hidden = !rawMsg.length;
    if (rawMsg.length) {
      subjectLenEl.textContent = subjectLen + "/" + SUBJECT_LIMIT;
      subjectLenEl.toggleAttribute("data-warn", subjectLen > SUBJECT_LIMIT);
      subjectLenEl.title =
        "标题首行建议不超过 " + SUBJECT_LIMIT + " 字（当前 " + subjectLen + " 字）";
    }
    blankHint.hidden = !needsBlank;

    commitStat.toggleAttribute("data-error", conflict > 0);
    if (!repo) {
      commitStat.textContent = "";
    } else if (conflict > 0) {
      commitStat.textContent = "存在 " + conflict + " 个冲突";
    } else if (staged > 0) {
      commitStat.textContent = "已选 " + staged + " 个";
    } else if (amend) {
      commitStat.textContent = "修改上次提交";
    } else if (untrackedMany) {
      commitStat.textContent = working > 0 ? "未暂存 " + working + "+ 个" : "未跟踪 20+ 个";
    } else if (unstagedTotal > 0) {
      commitStat.textContent = "未暂存 " + unstagedTotal + " 个";
    } else {
      commitStat.textContent = "工作区干净";
    }

    const baseLabel = amend ? "修改提交" : "提交";
    commitBtn.textContent = staged > 0 ? baseLabel + " (" + staged + ")" : baseLabel;
    const canCommit =
      !!repo &&
      !busy &&
      conflict === 0 &&
      hasMsg &&
      (amend || staged > 0 || working > 0 || hasUntracked);
    commitBtn.disabled = !canCommit;
    const canPush = !!repo?.branch && !!repo?.remotes?.length;
    commitPushBtn.disabled = !canCommit || !canPush;
    commitPushBtn.title = !canPush
      ? !repo?.branch
        ? "当前处于游离 HEAD，无法推送"
        : "当前仓库未配置远程仓库"
      : "提交并打开推送预览 (Ctrl+Shift+Enter)";
  }

  function cancelDraft() {
    draftSeq++;
    drafting = false;
    if (!draftJob) return;
    const job = draftJob;
    draftJob = null;
    invoke("draftCommitCancel", { cwd: job.cwd, id: job.id }).catch(() => {});
  }

  function buildFallbackPrompt(stagedPaths) {
    const { repo } = getState();
    const source = getSession?.()?.kind === "group" && repo?.root
      ? "当前仓库（" + repo.root + "）"
      : "当前仓库";
    const extraRule = prefs.ai?.prompt?.trim() ? " 额外要求：" + prefs.ai.prompt.trim() : "";
    if (stagedPaths.length) {
      const shown = stagedPaths.slice(0, 20).join("、");
      const more = stagedPaths.length > 20 ? " 等共 " + stagedPaths.length + " 个文件" : "";
      return (
        "请查看" + source + "已暂存的改动（" +
        shown +
        more +
        "），帮我生成一条简洁规范的中文 Git 提交消息（遵循 Conventional Commits 规范，只输出提交消息本身）。" +
        extraRule
      );
    }
    if (amendBox.checked) {
      return (
        "请查看" + source + "最新一次提交（HEAD）的改动，帮我重新润色一条简洁规范的中文 Git 提交消息（遵循 Conventional Commits 规范，只输出提交消息本身）。" +
        extraRule
      );
    }
    return (
      "请查看" + source + "当前的未提交改动，帮我生成一条简洁规范的中文 Git 提交消息（遵循 Conventional Commits 规范，只输出提交消息本身）。" +
      extraRule
    );
  }

  msgInput.oninput = () => {
    const { repo } = getState();
    if (repo) drafts.set(repo.root, msgInput.value);
    if (amendAutoFill !== null && msgInput.value !== amendAutoFill) amendAutoFill = null;
    update();
  };
  msgInput.onkeydown = (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
      event.preventDefault();
      submitCommit(event.shiftKey);
    }
  };
  insertBlankBtn.onclick = () => {
    const { repo } = getState();
    const lines = msgInput.value.split(/\r?\n/);
    if (lines.length >= 2 && lines[1].trim()) {
      msgInput.value = [lines[0], "", ...lines.slice(1)].join("\n");
      if (repo) drafts.set(repo.root, msgInput.value);
      update();
    }
    msgInput.focus();
  };

  amendBox.onchange = async () => {
    const req = ++amendSeq;
    const { repo } = getState();
    if (!amendBox.checked) {
      if (amendAutoFill !== null && msgInput.value === amendAutoFill) {
        msgInput.value = "";
        if (repo) drafts.delete(repo.root);
      }
      amendAutoFill = null;
      update();
      return;
    }
    if (!repo) {
      amendBox.checked = false;
      update();
      return;
    }
    try {
      const info = await invoke("amendInfo", { cwd: repo.root });
      if (req !== amendSeq || getState().repo?.root !== repo.root || !amendBox.checked) return;
      if (!info.enabled) {
        amendBox.checked = false;
        notify(info.reason);
      } else if (!msgInput.value.trim() && info.message) {
        amendAutoFill = info.message;
        msgInput.value = info.message;
        drafts.set(repo.root, info.message);
        msgInput.focus();
      }
    } catch (e) {
      if (req !== amendSeq) return;
      amendBox.checked = false;
      notify("读取上次提交失败：" + e.message);
    } finally {
      update();
    }
  };

  historyBtn.onclick = async () => {
    const { repo, busy } = getState();
    if (!repo || busy) return;
    try {
      const repoMsgs = repo.head ? await invoke("recentMessages", { cwd: repo.root }) : [];
      if (getState().repo?.root !== repo.root) return;
      const merged = [];
      const seen = new Set();
      for (const msg of [...loadLocalHistory(), ...repoMsgs]) {
        const clean = msg.trim();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        merged.push(clean);
        if (merged.length >= 10) break;
      }
      if (!merged.length) {
        notify("暂无可复用的历史提交消息");
        return;
      }
      const rect = historyBtn.getBoundingClientRect();
      const items = merged.map((msg) => {
        const first = msg.split("\n")[0];
        return [
          "History",
          first,
          () => {
            amendAutoFill = null;
            msgInput.value = msg;
            drafts.set(repo.root, msg);
            update();
            msgInput.focus();
          },
        ];
      });
      getSync().openMenu(rect.left, rect.top - 4, items, "最近提交消息", true);
    } catch (e) {
      notify("读取历史提交消息失败：" + e.message);
    }
  };

  aiBtn.oncontextmenu = (event) => {
    event.preventDefault();
    getSync?.()?.openAiConfig?.(prefs, save, update);
  };

  aiBtn.onclick = async () => {
    const { repo, busy, stagedPaths } = getState();
    if (!repo) return;
    if (drafting) {
      cancelDraft();
      update();
      notify("已取消 AI 生成提交消息");
      return;
    }
    if (busy) return;

    if (!isAiConfigured(prefs.ai)) {
      const prompt = buildFallbackPrompt(stagedPaths);
      if (insertIntoChatComposer(prompt)) {
        notify("未配置 AI 接口，已将生成提示填入对话框（右键 ✨ 可配置直连）");
      } else {
        try {
          await navigator.clipboard.writeText(prompt);
          notify("未配置 AI 接口，已复制生成提示词（右键 ✨ 可配置直连）");
        } catch (error) {
          notify("未配置 AI 接口，且无法自动填入对话框：" + error.message);
        }
      }
      return;
    }

    const seq = ++draftSeq;
    drafting = true;
    update();
    try {
      const id = await invoke("draftCommitStart", {
        cwd: repo.root,
        amend: amendBox.checked,
        config: prefs.ai,
      });
      if (seq !== draftSeq || getState().repo?.root !== repo.root) {
        invoke("draftCommitCancel", { cwd: repo.root, id }).catch(() => {});
        return;
      }
      draftJob = { cwd: repo.root, id };
      let result, err;
      do {
        await new Promise((r) => setTimeout(r, 300));
        if (seq !== draftSeq || getState().repo?.root !== repo.root) return;
        ({ message: result, error: err } = await invoke("draftCommitPoll", {
          cwd: repo.root,
          id,
        }));
      } while (!result && !err);
      if (seq !== draftSeq || getState().repo?.root !== repo.root) return;
      if (err) {
        notify(err);
      } else {
        amendAutoFill = null;
        msgInput.value = result;
        drafts.set(repo.root, result);
        msgInput.focus();
        notify("已生成提交消息");
      }
    } catch (error) {
      if (seq === draftSeq) notify("AI 生成失败：" + error.message);
    } finally {
      if (seq === draftSeq) {
        draftJob = null;
        drafting = false;
        update();
      }
    }
  };

  async function submitCommit(pushAfter = false) {
    const sync = getSync?.();
    const { repo, busy, counts } = getState();
    const message = msgInput.value;
    if (!repo || !sync || busy) return;
    const { staged, working, conflict, untracked, untrackedMany } = counts;
    if (conflict > 0) return notify("当前存在未解决的合并冲突，请先处理冲突。");
    if (!message.trim()) return msgInput.focus();
    const amend = amendBox.checked;
    if (pushAfter && (!repo.branch || !repo.remotes?.length)) return;

    let stageAll = false;
    const runningHint = getSession?.()?.running
      ? "（注意：当前会话的 Agent 正在运行，请确认工作区变动已完成）"
      : "";
    if (!amend && staged === 0) {
      const totalUnstaged = working + untracked;
      if (totalUnstaged === 0 && !untrackedMany) return notify("没有可提交的变更。");
      const ok = await sync.confirmAction({
        title: "暂存全部并提交",
        text:
          (untrackedMany
            ? "当前没有勾选已暂存文件，且仓库存在超过 20 个未跟踪文件。是否暂存全部更改（含所有未跟踪文件）并直接提交？"
            : "当前没有勾选已暂存文件。是否勾选全部 " +
              totalUnstaged +
              " 个更改" +
              (untracked ? "（含 " + untracked + " 个未跟踪文件）" : "") +
              "并直接提交？") + runningHint,
        button: pushAfter ? "暂存全部并提交推送" : "暂存全部并提交",
      });
      if (!ok) return;
      stageAll = true;
    } else if (runningHint) {
      const ok = await sync.confirmAction({
        title: amend ? "修改提交" : "提交更改",
        text: "当前会话的 Agent 正在运行，确认继续提交吗？",
        button: "继续提交",
      });
      if (!ok) return;
    }

    setBusy(true);
    try {
      const ok = await sync.commit({ message, amend, stageAll }, { pushAfter });
      if (ok) {
        saveLocalHistory(message);
        if (getState().repo?.root === repo.root) {
          drafts.delete(repo.root);
          msgInput.value = "";
          amendBox.checked = false;
          amendAutoFill = null;
        }
      }
    } finally {
      setBusy(false);
    }
  }

  commitBtn.onclick = () => submitCommit(false);
  commitPushBtn.onclick = () => submitCommit(true);

  return {
    update,
    syncRepo(next) {
      if (!next?.head || !next?.branch || next?.inProgress) {
        amendBox.checked = false;
        amendAutoFill = null;
      }
      update();
    },
    reset(next, sameRoot) {
      cancelDraft();
      amendSeq++;
      if (!sameRoot) {
        amendBox.checked = false;
        amendAutoFill = null;
        msgInput.value = next ? (drafts.get(next.root) ?? "") : "";
      }
      update();
    },
  };
}
