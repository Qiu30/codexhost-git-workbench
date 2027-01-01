import { directoryKey, requestHost, rpcId } from "./context.mjs";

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

export function insertIntoChatComposer(text) {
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

const choices = new Map();
const memberKey = (session) => session.roomId + "\0" + directoryKey(session.cwd);

export function chooseMember(session) {
  const matching = session.members.filter((m) => m.matchesCwd);
  const remembered = choices.get(memberKey(session));
  return session.members.find((m) => m.memberId === remembered)
    ?? matching.find((m) => m.memberId === session.defaultMemberId)
    ?? matching[0]
    ?? session.members[0];
}

export async function dispatchPromptToAi({ session, text, targetMemberId, targetMember, signal }) {
  const group = session.kind === "group";
  const failed = (error) => ({ ok: false, mode: "failed", queued: false, error });
  if (session.isRemote || (group ? !session.roomId || !targetMemberId : session.kind !== "session" || !session.id))
    return failed("缺少可用的本地会话或执行成员");
  const member = targetMember ?? session.members?.find((m) => m.memberId === targetMemberId);
  try {
    const result = group
      ? await requestHost("codexhost/groups/message/post", {
          roomId: session.roomId, content: text, targetMemberIds: [targetMemberId],
        }, signal)
      : await requestHost("session/prompt", {
          request: {
            requestId: rpcId(), sessionId: session.id, mode: "queue", content: [{ type: "text", text }],
          },
        }, signal);
    if (group && !result?.awakenedMemberIds?.includes(targetMemberId))
      return { ok: false, mode: "unawakened", queued: false, error: "消息已发送，但目标成员未被唤醒（可能已暂停或不可用）" };
    if (group) choices.set(memberKey(session), targetMemberId);
    return { ok: true, mode: "sent", queued: result?.queued ?? !!session.running, error: null };
  } catch (error) {
    const fallback = failed(error.message);
    if (signal?.aborted) return fallback;
    const mention = group && (member?.handle || member?.displayName);
    const fallbackText = mention ? "@" + mention + " " + text : text;
    try {
      if (insertIntoChatComposer(fallbackText)) return { ...fallback, mode: "composer" };
    } catch (cause) {
      console.warn("[git-workbench] 无法预填合并指令", cause);
    }
    try {
      await navigator.clipboard.writeText(fallbackText);
      return { ...fallback, mode: "clipboard" };
    } catch (cause) {
      return failed(error.message + "，无法预填或复制指令：" + cause.message);
    }
  }
}

export function mergePrompt(repo, source, dirty) {
  const { root, branch, head, mergeInfo } = repo;
  const dirtyParts = [];
  if (dirty?.trackedCount)
    dirtyParts.push((dirty.staged ? "含已暂存的 " : "") + dirty.trackedCount + " 个未提交改动");
  if (dirty?.untrackedCount)
    dirtyParts.push(dirty.untrackedCount + " 个未跟踪文件");
  const dirtyNote = dirtyParts.length
    ? `派发时工作区已有 ${dirtyParts.join("、")}，不得覆盖或混入合并提交。`
    : "";
  const task = source
    ? `来源分支 ${JSON.stringify("refs/" + source.kind + "/" + source.name)}，SHA ${source.sha}。
确认来源仍指向该 SHA 且没有进行中的 Git 操作。${dirtyNote}
若工作区无已暂存改动且本地改动与本次合并无文件重叠：理解双边改动意图后直接执行 git merge --no-ff --no-commit --no-autostash ${source.sha}（即使可以快进也保留合并提交）；严禁执行 git add . / git add -A / git commit -a，不得把用户原有未提交或未跟踪文件混进合并提交。
若工作区存在已暂存改动，或本地改动与本次合并文件重叠导致合并被拒绝：先用 git stash push -m "ai-merge-backup"（仅当未跟踪文件也会被覆盖时加 -u）安全隔离用户原有改动，再执行上述合并、解冲突、验证并完成本地合并提交；提交完成后立即执行 git stash pop 恢复用户改动（若恢复冲突，保留该 stash 条目并在对话中明确汇报，严禁覆盖或丢弃用户改动）。`
    : `继续现有合并，MERGE_HEAD 前缀 ${mergeInfo.head}，派发时剩余 ${mergeInfo.conflicts} 个冲突文件。核对 MERGE_HEAD、索引及已解决内容，保留已完成的解决，不要重新发起合并，也不要在合并中途执行 stash。先理解双边改动意图。`;
  return `请在本地独立完成这次 Git 合并、验证和提交。
工作目录 ${JSON.stringify(root)}，目标分支 ${JSON.stringify(branch)}，HEAD ${head}。
动手前先核对目录访问权限、仓库、当前分支、HEAD 和工作区状态；若仓库、分支、HEAD 或来源 SHA 与预期不符，停下汇报，不覆盖用户改动。
${task}
如有冲突，按业务语义整合双方改动，清除所有冲突标记，仅暂存本次合并相关文件，核实没有未解决冲突。
按项目实际运行相关构建、类型检查或聚焦测试。失败时尝试修复并重跑，无法解决则保留现场，停止提交并汇报阻塞原因。
验证通过后完成本地合并提交：提交信息仅使用标准单行合并标题（如 Merge branch '<来源分支>' into <当前分支> 或 Merge remote-tracking branch '<来源分支>' into <当前分支>），不要写提交正文。禁止推送、变基或压缩合并。最后核实 Git 状态，在对话中简报合并结果、提交 SHA、关键合并取舍和验证情况。`;
}
