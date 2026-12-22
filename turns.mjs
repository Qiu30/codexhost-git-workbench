// CH Web exposes these snapshots through its chat RPC, not the extension backend.
async function readTurn(sessionId, turn, signal) {
  const method = "codexhost/turnDiffs";
  const response = await fetch("api/" + method, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      type: "client-request",
      rpcId: crypto.randomUUID(),
      method,
      payload: { args: { request: { sessionId, turn } } },
    }),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  const { result } = await response.json();
  if (!result.ok) throw new Error(result.error.code);
  return result.value.diffs;
}

function turnFiles(diffs, cwd) {
  const files = new Map();
  const base = cwd ? cwd.replaceAll("\\", "/").replace(/\/$/, "") + "/" : "";
  for (const { path: source, oldText, newText } of diffs) {
    if (!source || (oldText !== null && typeof oldText !== "string") || typeof newText !== "string")
      throw new Error("无法读取改动片段");
    const full = source.replaceAll("\\", "/");
    const path = base && full.startsWith(base) ? full.slice(base.length) : full.replace(/^\/+/, "");
    let file = files.get(path);
    if (!file) {
      file = { path, source, status: oldText === null ? "A" : "M", fragments: [] };
      files.set(path, file);
    } else if (file.source !== source) throw new Error("存在重名路径");
    // Each entry is independent evidence, including repeated edits on the same lines.
    file.fragments.push({
      oldFile: oldText === null ? null : { name: path, contents: oldText },
      newFile: { name: path, contents: newText },
    });
  }
  return [...files.values()];
}

export function setupTurnLinks(api, prefs, open) {
  let pending;
  let replay;
  const cancel = () => pending?.controller.abort();
  api.track(
    api.session.onChange((next) => {
      if (next?.id !== pending?.sessionId) cancel();
    }),
  );
  api.track(cancel);
  document.addEventListener(
    "click",
    async (event) => {
      if (
        prefs.turnDiff === false ||
        (prefs.closed && prefs.autoOpen === false) ||
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.shiftKey ||
        event.metaKey ||
        event.altKey
      )
        return;
      const button = event.target.closest?.("button[title]");
      if (
        !button ||
        button === replay ||
        !button.matches(
          "[data-turn-changes] > div > span > button[title], [data-turn-changes] > ul > li > div > button[aria-label][title]:not([aria-expanded])",
        )
      )
        return;
      const card = button.closest("[data-turn-changes]");
      const title = button.title;
      const path = /^(?:打开|Open) (.+)$/s.exec(title)?.[1];
      const turn = Number(card.dataset.turnChanges);
      const session = api.session.getActive();
      if (
        !path ||
        !session ||
        !card.dataset.turnChanges ||
        !Number.isSafeInteger(turn) ||
        card.closest("[data-conversation-session]")?.dataset.conversationSession !== session.id
      )
        return;

      event.preventDefault();
      event.stopImmediatePropagation();
      cancel();
      const request = { sessionId: session.id, controller: new AbortController() };
      pending = request;
      const { signal } = request.controller;
      const current = () =>
        !signal.aborted &&
        !api.signal.aborted &&
        api.session.getActive()?.id === session.id &&
        prefs.turnDiff !== false;
      try {
        const diffs = await readTurn(session.id, turn, signal);
        if (!current()) return;
        const files = turnFiles(diffs, session.cwd);
        const selected = files.find((file) => file.source === path);
        if (!selected) throw new Error("没有匹配的本轮改动");
        open(files, selected);
      } catch (error) {
        if (!current()) return;
        console.warn("[git-workbench] 无法显示本轮改动，使用原生入口", turn, error.message);
        if (
          button.isConnected &&
          button.title === title &&
          Number(card.dataset.turnChanges) === turn
        ) {
          replay = button;
          try {
            button.click();
          } finally {
            replay = null;
          }
        }
      } finally {
        if (pending === request) pending = null;
      }
    },
    { capture: true, signal: api.signal },
  );
}
