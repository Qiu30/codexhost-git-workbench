const PAGE = "[data-group-chat-page]";
const LIVE = "[data-group-live-member]";

function displayPath(cwd) {
  const slash = cwd.replaceAll("\\", "/");
  const unc = cwd.startsWith("\\\\") || /^\/\/[^/]/.test(slash);
  const prefix = unc ? "//" : slash.startsWith("/") ? "/" : "";
  const parts = slash
    .slice(prefix.length)
    .split("/")
    .filter((segment) => segment && segment !== ".");
  const joined = prefix + parts.join("/");
  return /^[a-z]:$/i.test(joined) ? joined + "/" : joined || "/";
}

export function rpcId() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function directoryKey(cwd) {
  if (!cwd || !/^(?:[a-z]:[\\/]|\/|\\\\)/i.test(cwd)) return null;
  const path = displayPath(cwd);
  return /^(?:[a-z]:|\/\/)/i.test(path) ? path.toLowerCase() : path;
}

export function roomTargets(room) {
  if (room.remote != null) return { isRemote: true, targets: [], members: [] };
  const dirs = new Map();
  const members = [];
  const defaultKey = directoryKey(room.defaultCwd);
  if (defaultKey) dirs.set(defaultKey, { cwd: room.defaultCwd, names: [] });
  let hasRemote = false;
  for (const member of room.members) {
    if (member.status === "removed") continue;
    if (member.hostId != null || member.remote != null) {
      hasRemote = true;
      continue;
    }
    const key = directoryKey(member.cwd) ?? defaultKey;
    if (member.status === "active") {
      const { memberId, displayName, handle } = member;
      members.push({ memberId, displayName, handle, cwdKey: key });
    }
    if (!key || key === defaultKey) continue;
    if (!dirs.has(key)) dirs.set(key, { cwd: member.cwd, names: [] });
    const name = member.displayName || member.handle || "成员";
    const entry = dirs.get(key);
    if (!entry.names.includes(name)) entry.names.push(name);
  }

  const keys = [...dirs.keys()];
  const targets = keys.map((key) => {
    const { cwd, names } = dirs.get(key);
    const path = displayPath(cwd);
    const parts = path.split("/");
    let depth = 1;
    while (depth < parts.length) {
      const suffix = "/" + key.split("/").slice(-depth).join("/");
      if (!keys.some((other) => other !== key && other.endsWith(suffix))) break;
      depth++;
    }
    const name = parts.slice(-depth).join("/") || path;
    const isDefault = key === defaultKey;
    const label = (isDefault ? "群默认" : names.join("、")) + " · " + name;
    return { key, cwd, label, isDefault };
  });
  const defaultMemberId = [room.unmentionedMemberId, room.leaderMemberId]
    .find((id) => id && members.some((member) => member.memberId === id));
  return { targets, isRemote: !targets.length && hasRemote, members, defaultMemberId };
}

export function resolveTarget(targets, key) {
  const selected = targets.find((target) => target.key === key);
  const target = selected ?? targets[0];
  return { target, removed: !!key && !selected };
}

export async function requestHost(method, args, signal) {
  const response = await fetch("api/" + method, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      type: "client-request",
      rpcId: rpcId(),
      method,
      payload: { args },
    }),
  });
  if (!response.ok) throw new Error("HTTP " + response.status);
  const { result } = await response.json();
  if (!result.ok) throw new Error(result.error?.message || result.error?.code || "Host 请求失败");
  return result.value;
}

export function setupContext(api, { closed, onChange, onRoomActivity, notify }) {
  const selections = new Map();
  let current, page, controller, activityTimer, liveTimer, lastGroups, updatedAtMs, retriedAt, unwatch;
  let sequence = 0, steering = false, dirty = false;

  function emit(next) {
    current = next;
    onChange(next);
  }

  function cancel() {
    sequence++;
    controller?.abort();
    clearTimeout(activityTimer);
    clearTimeout(liveTimer);
    dirty = false;
  }

  function choose(group, target) {
    if (target && !target.isDefault) selections.set(group.roomId, target.key);
    else selections.delete(group.roomId);
    const members = group.members.map((m) => ({ ...m, matchesCwd: m.cwdKey === target?.key }));
    emit({ ...group, members, selectedKey: target?.key, cwd: target?.cwd ?? null });
  }

  const running = () => steering || !!page.querySelector(LIVE);

  function emptyGroup(roomId, error) {
    emit({
      kind: "group", id: roomId, roomId, cwd: null, isRemote: false, running: false,
      loading: !error, error,
    });
  }

  async function load(activity = false) {
    const roomId = current?.roomId;
    if (!roomId || closed) return;
    controller?.abort();
    controller = new AbortController();
    const request = ++sequence;
    if (!activity && !current.loading) emptyGroup(roomId);
    let room;
    try {
      ({ room } = await requestHost("codexhost/groups/get", { roomId, limit: 1 }, controller.signal));
      if (room.roomId !== roomId) throw new Error("群聊信息不匹配");
    } catch (error) {
      if (request !== sequence) return;
      console.warn("[git-workbench] 读取群聊工作区失败", roomId, error);
      emptyGroup(roomId, "读取群聊工作区失败，请刷新重试");
      return;
    }
    if (request !== sequence) return;
    steering = !!room.steerTargets?.length;
    const roomTime = Date.parse(room.updatedAt);
    const behind = Number.isFinite(roomTime) && updatedAtMs != null && roomTime < updatedAtMs;
    if (Number.isFinite(roomTime) && (updatedAtMs == null || roomTime > updatedAtMs))
      updatedAtMs = roomTime;
    if (behind && retriedAt !== updatedAtMs) {
      retriedAt = updatedAtMs;
      dirty = true;
      scheduleActivity();
      return;
    }
    const group = roomTargets(room);
    const { targets } = group;
    const { target, removed } = resolveTarget(targets, selections.get(roomId));
    const previous = current;
    choose({ kind: "group", id: roomId, roomId, ...group, running: running() }, target);
    if (removed) {
      notify(
        target?.isDefault
          ? "原成员目录已移除，已切换回群默认目录"
          : target
            ? "原成员目录已移除，已切换至：" + target.label
            : "原成员目录已移除，当前群聊已无可用本地工作目录",
      );
    }
    // switchSession already refreshes a new directory or a finished turn.
    if (activity && previous.cwd === current.cwd && !(previous.running && !current.running))
      onRoomActivity();
  }

  function detect() {
    const active = api.session.getActive();
    const previousPage = page;
    page = active === null ? document.querySelector(PAGE) : null;
    const roomId = page?.getAttribute("data-group-chat-page")?.trim() || null;
    if (page && page === previousPage && current?.roomId === roomId) return;
    cancel();
    steering = false;
    retriedAt = undefined;
    updatedAtMs = lastGroups?.[roomId]?.updatedAtMs;
    if (!page) {
      unwatch?.();
      unwatch = lastGroups = undefined;
      return emit(active && { ...active, kind: "session" });
    }
    emptyGroup(roomId);
    unwatch ??= api.threads?.watchGroups?.(onGroups);
    if (roomId) load();
  }

  function scheduleActivity() {
    clearTimeout(activityTimer);
    if (!dirty || document.hidden) return;
    activityTimer = setTimeout(() => {
      dirty = false;
      load(true);
    }, 180);
  }

  function onGroups({ groups }) {
    const id = current.roomId;
    const previous = updatedAtMs;
    const next = groups[id]?.updatedAtMs;
    lastGroups = groups;
    if (next != null && (updatedAtMs == null || next > updatedAtMs)) updatedAtMs = next;
    if (closed) return;
    if (!id || previous == null || next == null || next <= previous) return;
    dirty = true;
    scheduleActivity();
  }

  const observer = new MutationObserver((records) => {
    if (current?.kind === "session") return;
    if ((page && !page.isConnected) || records.some((r) => r.attributeName === "data-group-chat-page"))
      return detect();
    const selector = page ? LIVE : PAGE;
    const touches = (node) =>
      node.nodeType === 1 && (node.matches(selector) || node.querySelector(selector));
    for (const record of records) {
      if (page && (closed || !current.roomId || !page.contains(record.target))) continue;
      if (record.type === "childList") {
        if (![...record.addedNodes, ...record.removedNodes].some(touches)) continue;
      }
      if (!page) return detect();
      clearTimeout(liveTimer);
      liveTimer = setTimeout(() => {
        const next = running();
        if (next !== current.running) emit({ ...current, running: next });
      }, 60);
      break;
    }
  });
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-group-chat-page", "data-group-live-member"],
  });
  const unsubscribe = api.session.onChange(detect);
  document.addEventListener("visibilitychange", scheduleActivity);
  api.track(() => {
    observer.disconnect();
    unsubscribe();
    unwatch?.();
    document.removeEventListener("visibilitychange", scheduleActivity);
    cancel();
  });
  detect();
  return {
    setClosed(value) {
      closed = value;
      if (closed) {
        cancel();
        if (current?.roomId) emptyGroup(current.roomId);
      } else if (current?.roomId) {
        updatedAtMs = lastGroups?.[current.roomId]?.updatedAtMs;
        load();
      }
    },
    refresh: () => load(),
    selectTarget(key) {
      const target = current?.targets?.find((item) => item.key === key);
      if (target) choose(current, target);
    },
  };
}
