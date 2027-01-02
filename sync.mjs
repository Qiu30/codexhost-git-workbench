import { randomUUID } from "node:crypto";
import { lstat, realpath, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const progressNames = {
  merge: "合并（Merge）",
  rebase: "变基（Rebase）",
  "cherry-pick": "Cherry-Pick",
  revert: "Revert",
  bisect: "Bisect",
};

function explain(error) {
  if (error.killed) return "Git 操作超时，请先 Fetch 核实远端状态。";
  if (!error.cmd) return error.message;
  const message = error.stderr + "\n" + error.stdout;
  if (/your local changes (?:to|would be overwritten)|local changes to/i.test(message))
    return "目标操作与当前工作区已修改的文件冲突，已中止且未改动仓库。请先提交或暂存相关改动后重试。";
  if (/would be overwritten|would be removed|would lose untracked files/i.test(message))
    return "本地未跟踪或被忽略的文件/目录会被覆盖，已中止且未改动仓库。请先处理相关文件后重试。";
  if (
    /not possible to fast-forward|diverg|non-fast-forward|fetch first|rejected.*behind/i.test(
      message,
    )
  )
    return "无法快进，请先 Fetch 查看差异。如果分支已分叉，请交给 AI 处理。";
  if (
    /authentication|permission denied|could not read Username|publickey|403|repository not found/i.test(
      message,
    )
  )
    return "远端访问失败，请检查仓库权限、本机 Git 凭据或 SSH 配置。";
  if (/could not resolve|unable to access|connection|could not read from remote/i.test(message))
    return "无法连接远端，请检查网络和远程仓库配置。";
  if (/already checked out|already used by worktree|cannot delete branch.*checked out|used by worktree/i.test(message))
    return "该分支当前正被检出或在其他工作树中使用。";
  if (/not fully merged/i.test(message))
    return "该分支包含尚未合并的提交，已取消安全删除。如确认不再需要，请勾选「强制删除」后重试。";
  if (/already exists|cannot lock ref/i.test(message))
    return "分支已存在或引用被占用，请刷新后重试。";
  if (/invalid branch name|not a valid branch name/i.test(message))
    return "分支名无效，请检查名称。";
  if (/please tell me who you are|unable to auto-detect email|empty ident name/i.test(message))
    return "尚未配置 Git 用户名或邮箱，请先配置 user.name 和 user.email。";
  if (/nothing to commit|nothing added to commit/i.test(message))
    return "没有可提交的变更。";
  if (/pre-commit|commit-msg|prepare-commit-msg|post-commit/i.test(message))
    return "提交被 Git 钩子拦截，请在终端检查钩子输出。";
  if (/rejected|hook declined/i.test(message)) return "推送被拒绝，请检查分支保护规则和提交权限。";
  return "Git 操作失败（" + error.code + "），请在终端检查仓库状态。";
}

function validatePaths(paths) {
  if (!Array.isArray(paths) || !paths.length || paths.length > 5000)
    throw new Error("文件路径列表无效。");
  const clean = [];
  for (const raw of paths) {
    if (
      typeof raw !== "string" ||
      !raw ||
      raw.includes("\0") ||
      raw.startsWith("/") ||
      raw.startsWith("\\") ||
      /^[a-zA-Z]:/.test(raw) ||
      raw.split(/[\\/]/).includes("..")
    ) {
      throw new Error("文件路径无效。");
    }
    clean.push(raw);
  }
  return clean;
}

function checkRepo(repo, params) {
  if (
    !repo ||
    repo.root !== params.cwd ||
    (params.op !== "fetch" && (repo.head !== params.head || repo.branch !== params.branch))
  )
    throw new Error("仓库或当前分支已改变，请刷新后重试。");
}

function destination(repo, params) {
  const { remote, target } = params;
  const expected = repo.upstream?.target ?? "refs/heads/" + repo.branch;
  if (
    !repo.branch ||
    !repo.head ||
    !repo.remotes.includes(remote) ||
    (repo.upstream && repo.upstream.remote !== remote) ||
    !expected.startsWith("refs/heads/") ||
    target !== expected
  )
    throw new Error("远程跟踪信息已改变或不受支持，请刷新后检查目标分支。");
  const name = remote + "/" + target.slice("refs/heads/".length);
  const tip = repo.refs.find((r) => r.kind === "remotes" && r.name === name)?.sha;
  if (repo.upstream && (!tip || repo.upstream.name !== name))
    throw new Error("找不到跟踪分支，请先 Fetch 检查远端。");
  return { name, tip };
}

function formatConflictList(files) {
  if (!files.length) return "";
  const preview = files.slice(0, 5).join("、");
  return "冲突文件：" + preview + (files.length > 5 ? " 等 " + files.length + " 个文件" : "") + "。";
}

export function syncOperations(
  git,
  repository,
  inProgressState,
  { repositoryDirs, repositorySnapshot, parsePorcelainV2, invalidateRepoCache },
) {
  const busy = new Set();
  const jobs = new Map();

  async function inspectCommitTarget(cwd, expected, sha) {
    if (typeof sha !== "string" || !oidPattern.test(sha)) throw new Error("提交 ID 无效。");
    let dirs;
    try {
      dirs = await repositoryDirs(cwd);
    } catch (error) {
      if (error.stderr?.includes("not a git repository"))
        throw new Error("仓库或当前分支已改变，请刷新后重试。");
      throw error;
    }
    if (dirs.root !== expected.cwd) throw new Error("仓库或当前分支已改变，请刷新后重试。");

    const { root, gitDir } = dirs;
    const expectedHead = expected.head ?? "";
    const [statusRaw, inProgress, metaRaw, pushedRaw, ancestorRaw] = await Promise.all([
      git(root, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=no"]),
      inProgressState(gitDir),
      git(root, ["show", "--no-patch", "--format=%H%x00%P%x00%s", sha + "^{commit}", "--"]).catch(
        () => "",
      ),
      git(
        root,
        ["for-each-ref", "--contains=" + sha, "--count=1", "--format=%(refname:short)", "refs/remotes"],
        true,
      ),
      expectedHead && sha !== expectedHead
        ? git(root, ["merge-base", sha, expectedHead], true)
        : Promise.resolve(expectedHead ? sha : ""),
    ]);

    const status = parsePorcelainV2(statusRaw);
    if (status.head !== expectedHead || status.branch !== (expected.branch ?? ""))
      throw new Error("仓库或当前分支已改变，请刷新后重试。");

    if (!metaRaw) throw new Error("找不到目标提交，请刷新后重试。");
    const [resolved, parentLine, ...subjectParts] = metaRaw.trimEnd().split("\0");
    if (resolved !== sha) throw new Error("找不到目标提交，请刷新后重试。");

    const parents = parentLine ? parentLine.split(" ") : [];
    const subject = subjectParts.join("\0");
    const pushedRemote = pushedRaw.trim();
    const isAncestor = !!status.head && ancestorRaw.trim() === sha;
    const missingUpstream = !!status.head && !!status.upstreamName && !status.ab;
    const blocked = inProgress
      ? "当前仓库有进行中的 " + progressNames[inProgress] + " 操作，请先完成或中止。"
      : status.conflicts && "当前存在未解决的合并冲突，请先处理冲突。";
    const area =
      status.staged && status.unstaged ? "工作区和暂存区" : status.staged ? "暂存区" : "工作区";
    const stagedBlocked =
      blocked || (status.staged && "暂存区存在未提交改动，请先提交或取消暂存后再操作。");
    const dirty =
      blocked ||
      ((status.staged || status.unstaged) && area + "存在未提交改动，请先提交或清理后再操作。");
    const unavailable = !status.head
      ? "当前仓库还没有提交。"
      : !status.branch && "当前处于游离 HEAD，请先切换到本地分支。";
    const merge = parents.length > 1;
    const latest = sha === status.head;
    const published = missingUpstream
      ? "找不到上游跟踪分支，请先 Fetch 核实远端状态。"
      : pushedRemote && "该提交已推送至远端（" + pushedRemote + "），禁止改写已推送历史。";
    const outside = !isAncestor && "该提交不在当前分支历史中。";
    const rewriteBase =
      unavailable ||
      (!parents.length && "无法改写根提交。") ||
      (merge && "不支持改写合并提交。") ||
      outside ||
      published;
    const dropBlocked = rewriteBase || dirty;

    let subsequentCount = 0;
    let hasMerge = false;
    if (!dropBlocked && !latest) {
      const rangeRaw = (
        await git(root, ["rev-list", "--parents", sha + ".." + status.head, "--"])
      ).trim();
      const lines = rangeRaw ? rangeRaw.split("\n") : [];
      subsequentCount = lines.length;
      hasMerge = lines.some((line) => line.split(" ").length > 2);
    }

    const capability = (reason, extra) =>
      reason ? { enabled: false, reason } : { enabled: true, ...extra };
    const create = capability(blocked);
    const cherryPick = capability(
      unavailable ||
        (latest && "该提交已是当前分支最新提交（HEAD）。") ||
        (merge && "暂不支持 Cherry-Pick 合并提交。") ||
        stagedBlocked,
    );
    const revert = capability(
      unavailable || (merge && "暂不支持 Revert 合并提交。") || outside || stagedBlocked,
    );
    const parent = parents[0];
    const undo = capability(
      unavailable || (!latest && "仅支持撤销当前分支最新提交（HEAD）。") || rewriteBase || blocked,
      { parent },
    );
    const drop = capability(
      dropBlocked || (hasMerge && "该提交与 HEAD 之间存在合并提交，不支持删除非线性历史中的提交。"),
      { parent, subsequentCount },
    );

    return {
      repo: { root, head: status.head, branch: status.branch },
      gitDir,
      commit: { sha, subject, parents },
      actions: { create, cherryPick, undo, revert, drop },
    };
  }

  async function abortAndExplain(cwd, repo, gitDir, kind, label, sha, error) {
    const rawConflicts = (
      await git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"], true)
    )
      .split("\0")
      .filter(Boolean);
    const active = await inProgressState(gitDir);
    const output = (error.stderr ?? "") + "\n" + (error.stdout ?? "");
    const isEmpty =
      !rawConflicts.length &&
      /nothing to commit|previous cherry-pick is now empty|commit is empty|empty commit/i.test(output);
    const emptyMessage = kind === "cherry-pick"
      ? "该提交的改动已存在于当前分支，无需重复 Cherry-Pick。"
      : "该提交的反向改动为空，无需生成新提交。";
    if (active) {
      try {
        await git(cwd, [kind, "--abort"], false, "utf8", 30000);
      } catch {
        throw new Error(
          label +
            " 失败且自动恢复未完成，请立即在终端检查仓库状态并执行 git " +
            kind +
            " --abort。",
        );
      }
      const [afterState, afterHead, afterBranch] = await Promise.all([
        inProgressState(gitDir),
        git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD"], true),
        git(cwd, ["symbolic-ref", "--quiet", "HEAD"], true),
      ]);
      if (
        afterState ||
        afterHead.trim() !== repo.head ||
        afterBranch.trim() !== "refs/heads/" + repo.branch
      ) {
        throw new Error(
          label +
            " 中止后仓库状态校验未通过，请在终端核实当前分支与提交状态。",
        );
      }
      if (kind === "rebase" && isEmpty)
        return new Error("重放会导致后续提交变空，为避免静默丢失后续提交，已中止并恢复仓库原状。");
      if (isEmpty) return new Error(emptyMessage);
      if (/would be overwritten|would be removed/i.test(output)) return new Error(explain(error));
      if (rawConflicts.length || /conflict|could not apply|could not revert/i.test(output)) {
        return new Error(
          label +
            "（" +
            sha.slice(0, 9) +
            "）时发生冲突，已自动中止并恢复仓库原状。" +
            formatConflictList(rawConflicts) +
            "如需手动解决冲突，请在终端执行或交给 AI 处理。",
        );
      }
      return new Error(label + " 未能完成，已自动中止并恢复仓库原状。");
    }

    return new Error(isEmpty && kind !== "rebase" ? emptyMessage : explain(error));
  }

  async function commitActions(cwd, params) {
    const { commit, actions } = await inspectCommitTarget(cwd, params, params.sha);
    return { commit, actions };
  }

  async function amendInfo(cwd, params) {
    const dirs = await repositoryDirs(cwd);
    if (dirs.root !== params.cwd) throw new Error("仓库已改变，请刷新后重试。");
    const [statusRaw, inProgress] = await Promise.all([
      git(dirs.root, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=no"]),
      inProgressState(dirs.gitDir),
    ]);
    const status = parsePorcelainV2(statusRaw);
    if (inProgress)
      return { enabled: false, reason: "当前仓库有进行中的 " + progressNames[inProgress] + " 操作。" };
    if (status.conflicts) return { enabled: false, reason: "当前存在未解决的合并冲突。" };
    if (!status.head) return { enabled: false, reason: "当前仓库还没有提交，无法 Amend。" };
    if (!status.branch) return { enabled: false, reason: "当前处于游离 HEAD，请先切换到本地分支。" };
    if (status.upstreamName && !status.ab)
      return { enabled: false, reason: "找不到上游跟踪分支，请先 Fetch 核实远端状态。" };
    const [pushedRaw, message] = await Promise.all([
      git(
        dirs.root,
        ["for-each-ref", "--contains=" + status.head, "--count=1", "--format=%(refname:short)", "refs/remotes"],
        true,
      ),
      git(dirs.root, ["show", "--no-patch", "--format=%B", status.head, "--"]),
    ]);
    const pushedRemote = pushedRaw.trim();
    if (pushedRemote) {
      return {
        enabled: false,
        reason: "最新提交已推送至远端（" + pushedRemote + "），禁止 Amend 改写已推送历史。",
      };
    }
    return { enabled: true, head: status.head, message: message.replace(/\r\n/g, "\n").trimEnd() };
  }

  async function recentMessages(cwd) {
    const dirs = await repositoryDirs(cwd);
    const raw = await git(
      dirs.root,
      ["log", "--no-decorate", "--max-count=12", "-z", "--format=%B", "HEAD", "--"],
      true,
    ).catch((error) => (error.code === 128 ? "" : Promise.reject(error)));
    const messages = [];
    const seen = new Set();
    for (const part of raw.split("\0")) {
      const msg = part.replace(/\r\n/g, "\n").trim();
      if (!msg || seen.has(msg)) continue;
      seen.add(msg);
      messages.push(msg);
      if (messages.length >= 8) break;
    }
    return messages;
  }

  async function withLock(cwd, fn) {
    const dirs = await repositoryDirs(cwd);
    if (busy.has(dirs.commonDir)) throw new Error("当前仓库有 Git 操作正在进行。");
    busy.add(dirs.commonDir);
    try {
      return await fn(dirs);
    } catch (error) {
      throw new Error(explain(error));
    } finally {
      invalidateRepoCache(cwd);
      busy.delete(dirs.commonDir);
    }
  }

  async function stage(cwd, { paths, all = false } = {}) {
    return withLock(cwd, async ({ root }) => {
      if (all) {
        await git(root, ["add", "-A"]);
      } else {
        const list = validatePaths(paths);
        await git(
          root,
          ["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"],
          false,
          "utf8",
          30000,
          list.join("\0") + "\0",
        );
      }
      return true;
    });
  }

  async function unstage(cwd, { paths, all = false } = {}) {
    return withLock(cwd, async ({ root }) => {
      const head = (await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], true)).trim();
      if (all) {
        if (head) await git(root, ["reset", "-q", "HEAD", "--"]);
        else await git(root, ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--", "."]);
      } else {
        const list = validatePaths(paths);
        const input = list.join("\0") + "\0";
        if (head) {
          await git(
            root,
            ["restore", "--staged", "--source=HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"],
            false,
            "utf8",
            30000,
            input,
          );
        } else {
          await git(
            root,
            ["rm", "--cached", "-r", "-q", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"],
            false,
            "utf8",
            30000,
            input,
          );
        }
      }
      return true;
    });
  }

  async function localStat(file) {
    try {
      return await lstat(file);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async function ensurePlainParents(root, path) {
    const parts = path.split(/[\\/]/).slice(0, -1);
    let cur = root;
    for (const part of parts) {
      cur = join(cur, part);
      const stat = await localStat(cur);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    return true;
  }

  async function rollback(cwd, { head, branch, items, deleteNew = false } = {}) {
    return withLock(cwd, async ({ root }) => {
      const { repo, status } = await repositorySnapshot(cwd);
      checkRepo(repo, { cwd, head, branch });
      if (repo.inProgress) throw new Error("请先完成或中止当前 Git 操作。");
      if (status.conflicts) throw new Error("请先解决合并冲突。");
      if (!Array.isArray(items) || !items.length || items.length > 5000)
        throw new Error("文件路径列表无效。");
      deleteNew = Boolean(deleteNew);
      const checkPath = (path) => {
        if (path.split(/[\\/]/).some((part) => !part || part === "." || /^\.git$/i.test(part)))
          throw new Error("文件路径无效：" + path);
      };
      const itemPaths = [];
      const oldPaths = [];
      const expected = new Map();
      for (const item of items) {
        if (!item || typeof item !== "object" || !["restore", "unstage", "delete"].includes(item.action))
          throw new Error("回滚参数无效。");
        if (item.oldPath != null && typeof item.oldPath !== "string")
          throw new Error("回滚参数无效。");
        if (item.action === "delete" && !deleteNew)
          throw new Error("未勾选删除磁盘文件，无法执行删除：" + item.path);
        itemPaths.push(item.path);
        if (item.oldPath) oldPaths.push(item.oldPath);
        if (expected.has(item.path)) throw new Error("存在重复的回滚路径：" + item.path);
        expected.set(item.path, { action: item.action, oldPath: item.oldPath ?? null });
      }
      validatePaths(itemPaths).forEach(checkPath);
      if (oldPaths.length) validatePaths(oldPaths).forEach(checkPath);
      const records = (await git(root, [
        "-c", "status.renames=copies", "status", "--porcelain=v2", "-z", "--untracked-files=all",
      ])).split("\0");
      const entries = new Map();
      const untracked = new Set();
      for (let i = 0; i < records.length; i++) {
        const row = records[i];
        if (row.startsWith("? ")) {
          untracked.add(row.slice(2));
          continue;
        }
        if (!row) continue;
        if (!/^[12] /.test(row)) throw new Error("工作区状态已改变，请刷新后重试。");
        // v2 的固定字段之后是原始文件名，可能含空格和换行。
        const pair = row[0] === "2";
        const fields = row.split(" ", pair ? 9 : 8);
        const path = row.slice(fields.join(" ").length + 1);
        const source = pair ? records[++i] : null;
        const [, xy, sub, headMode] = fields;
        const oldPath = xy.includes("R") ? source : null;
        // 复制记录的 HEAD 模式属于源文件，目标按新增处理。
        const entry = {
          path, oldPath, xy,
          submodule: sub.startsWith("S"),
          added: xy.includes("C") || headMode === "000000",
        };
        entries.set(path, entry);
      }

      const restore = [], unstage = [], remove = [];
      const result = { restored: 0, unstaged: 0, deleted: 0 };
      const base = await realpath(root);
      for (const [name, intent] of expected) {
        const entry = entries.get(name);
        if (!entry && !untracked.has(name)) throw new Error("文件状态已改变，请刷新：" + name);
        const { path, oldPath } = entry ?? { path: name, oldPath: null };
        if (entry?.submodule) throw new Error("不支持回滚子模块：" + path);
        const current = entry && !entry.added ? await localStat(join(root, path)) : null;
        if (current?.isDirectory())
          throw new Error("文件路径已被目录占用：" + path);
        if (oldPath) {
          if (intent.action !== "restore" || intent.oldPath !== oldPath)
            throw new Error("文件状态已改变，请刷新后重新确认：" + path);
          checkPath(oldPath);
          checkPath(path);
          if (untracked.has(oldPath) || await localStat(join(root, oldPath)))
            throw new Error("无法回滚重命名：原路径 " + oldPath + " 已被其他本地文件占用");
          restore.push(oldPath, path);
          result.restored++;
        } else if (entry && !entry.added) {
          if (intent.action !== "restore" || intent.oldPath !== null)
            throw new Error("文件状态已改变，请刷新后重新确认：" + path);
          if (entry.xy[0] === "D" && current)
            throw new Error("原路径已被其他本地文件占用：" + path);
          restore.push(path);
          result.restored++;
        } else {
          if (intent.oldPath !== null)
            throw new Error("文件状态已改变，请刷新后重新确认：" + path);
          const file = join(root, path);
          const stat = deleteNew ? await localStat(file) : null;
          const actualAction = !deleteNew
            ? (entry ? "unstage" : null)
            : (!stat && entry?.xy[1] === "D" ? "unstage" : "delete");
          if (actualAction !== intent.action)
            throw new Error("文件状态已改变，请刷新后重新确认：" + path);
          if (entry) unstage.push(path);
          if (actualAction === "unstage") {
            result.unstaged++;
            continue;
          }
          if (!(await ensurePlainParents(root, path)))
            throw new Error("无法安全删除：" + path);
          const parent = relative(base, await realpath(dirname(file)));
          if (isAbsolute(parent) || parent.split(sep).some((part) => part === ".." || /^\.git$/i.test(part)) ||
              !(stat?.isFile() || stat?.isSymbolicLink()))
            throw new Error("无法安全删除：" + path);
          remove.push(file);
        }
      }
      if (!restore.length && !unstage.length && !remove.length)
        throw new Error("仅选中了未跟踪文件，请先勾选删除磁盘上的新建/未跟踪文件。");
      const apply = (args, list) => git(root,
        [...args, "--pathspec-from-file=-", "--pathspec-file-nul"],
        false, "utf8", 30000, list.join("\0") + "\0");
      if (restore.length) await apply(["restore", "--source=HEAD", "--staged", "--worktree"], restore);
      if (unstage.length) await apply(head
        ? ["restore", "--source=HEAD", "--staged"]
        : ["rm", "--cached", "-f", "-q", "--ignore-unmatch"], unstage);
      for (const file of remove) {
        await unlink(file);
        result.deleted++;
      }
      return result;
    });
  }

  async function discard(cwd, { paths } = {}) {
    return withLock(cwd, async ({ root, gitDir }) => {
      const [statusRaw, inProgress] = await Promise.all([
        git(root, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=no"]),
        inProgressState(gitDir),
      ]);
      const status = parsePorcelainV2(statusRaw);
      if (inProgress)
        throw new Error("当前仓库有进行中的 " + progressNames[inProgress] + " 操作，请先完成或中止。");
      if (status.conflicts) throw new Error("当前存在未解决的合并冲突，请先处理冲突。");
      const list = validatePaths(paths);
      await git(
        root,
        ["restore", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"],
        false,
        "utf8",
        30000,
        list.join("\0") + "\0",
      );
      return true;
    });
  }

  async function listSubjects(cwd, range, limit) {
    const raw = await git(cwd, [
      "log", "--no-decorate", "--max-count=" + limit, "-z", "--format=%H%x00%s", ...range, "--",
    ]);
    const fields = raw.split("\0");
    const commits = [];
    for (let i = 0; i + 1 < fields.length; i += 2)
      commits.push({ sha: fields[i], subject: fields[i + 1] });
    return commits;
  }

  async function mergePreview(cwd, { ref, kind, sha, head, branch }) {
    const { repo, status } = await repositorySnapshot(cwd);
    checkRepo(repo, { cwd, head, branch });
    if (!repo.branch) throw new Error("当前处于游离 HEAD，请先切换到本地分支。");
    if (!repo.head) throw new Error("当前分支还没有提交。");
    if (repo.inProgress) throw new Error("请先完成进行中的 " + progressNames[repo.inProgress] + " 操作。");
    if (kind === "heads" && ref === branch) throw new Error("不能合并当前分支自身。");
    if (!["heads", "remotes"].includes(kind) ||
        !repo.refs.some((r) => r.kind === kind && r.name === ref && r.sha === sha))
      throw new Error("目标分支已变化，请刷新后重试。");
    if (status.conflicts)
      return { blocked: "当前工作区存在未解决的冲突，请先处理后再发起合并。" };
    const counts = await git(cwd, ["rev-list", "--left-right", "--count", head + "..." + sha, "--"]);
    const [localCount, incomingCount] = counts.trim().split(/\s+/).map(Number);
    if (!incomingCount) return { alreadyMerged: true };
    const [commits, untracked] = await Promise.all([
      listSubjects(cwd, [head + ".." + sha], 20),
      git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]),
    ]);
    const untrackedCount = untracked ? untracked.split("\0").filter(Boolean).length : 0;
    return {
      alreadyMerged: false,
      fastForward: !localCount,
      incomingCount,
      localCount,
      commits,
      dirty: {
        staged: status.staged,
        unstaged: status.unstaged,
        trackedCount: status.changeCount,
        untrackedCount,
      },
    };
  }

  async function preview(cwd, params) {
    const repo = await repository(cwd);
    checkRepo(repo, params);
    const { name, tip } = destination(repo, params);
    const range = tip ? [repo.head, "^" + tip] : [repo.head, "--not", "--remotes=" + params.remote];
    const [commits, total] = await Promise.all([
      listSubjects(cwd, range, 100),
      git(cwd, ["rev-list", "--count", ...range, "--"]),
    ]);
    return {
      name,
      tip: tip ?? null,
      commits,
      total: Number(total),
      behind: repo.upstream?.behind ?? 0,
    };
  }

  async function execute(cwd, params) {
    const { op, name, remote, target, sha } = params;
    const run = (...args) => git(cwd, args, false, "utf8", 120000);
    if (op === "commit") {
      const text = typeof params.message === "string" ? params.message.replace(/\r\n/g, "\n") : "";
      if (!text.trim()) throw new Error("请输入提交说明。");
      const dirs = await repositoryDirs(cwd);
      if (dirs.root !== params.cwd) throw new Error("仓库或当前分支已改变，请刷新后重试。");
      const [statusRaw, inProgress] = await Promise.all([
        git(dirs.root, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=no"]),
        inProgressState(dirs.gitDir),
      ]);
      const status = parsePorcelainV2(statusRaw);
      if (status.head !== (params.head ?? "") || status.branch !== (params.branch ?? ""))
        throw new Error("仓库或当前分支已改变，请刷新后重试。");
      if (status.conflicts) throw new Error("当前存在未解决的合并冲突，请先处理冲突。");
      const amend = !!params.amend;
      if (amend) {
        if (inProgress)
          throw new Error("当前仓库有进行中的 " + progressNames[inProgress] + " 操作，无法 Amend。");
        if (!status.head) throw new Error("当前仓库还没有提交，无法 Amend。");
        if (!status.branch) throw new Error("当前处于游离 HEAD，请先切换到本地分支。");
        if (status.upstreamName && !status.ab)
          throw new Error("找不到上游跟踪分支，请先 Fetch 核实远端状态。");
        const pushedRemote = (
          await git(
            dirs.root,
            ["for-each-ref", "--contains=" + status.head, "--count=1", "--format=%(refname:short)", "refs/remotes"],
            true,
          )
        ).trim();
        if (pushedRemote)
          throw new Error("最新提交已推送至远端（" + pushedRemote + "），禁止 Amend 改写已推送历史。");
      }
      if (params.stageAll) {
        await git(dirs.root, ["add", "-A"], false, "utf8", 60000);
      } else if (!amend && !status.staged) {
        throw new Error("当前没有已暂存的变更，请先暂存文件后再提交。");
      }
      const args = ["commit", "-F", "-"];
      if (amend) args.splice(1, 0, "--amend");
      await git(dirs.root, args, false, "utf8", 120000, text.endsWith("\n") ? text : text + "\n");
      const nextHead = (await git(dirs.root, ["rev-parse", "--short=9", "HEAD"])).trim();
      return (amend ? "已修改最新提交 · " : "已提交 · ") + nextHead;
    }
    if (op === "cherry-pick" || op === "undo" || op === "revert" || op === "drop") {
      const { repo, gitDir, actions } = await inspectCommitTarget(cwd, params, sha);
      if (op === "cherry-pick") {
        if (!actions.cherryPick.enabled) throw new Error(actions.cherryPick.reason);
        try {
          await run("-c", "core.editor=true", "cherry-pick", sha);
        } catch (error) {
          throw await abortAndExplain(cwd, repo, gitDir, "cherry-pick", "Cherry-Pick", sha, error);
        }
        return "已 Cherry-Pick 提交 " + sha.slice(0, 9);
      }
      if (op === "undo") {
        if (!actions.undo.enabled) throw new Error(actions.undo.reason);
        await run("reset", "--mixed", actions.undo.parent);
        return "已撤销提交 " + sha.slice(0, 9) + "，改动已保留在工作区";
      }
      if (op === "revert") {
        if (!actions.revert.enabled) throw new Error(actions.revert.reason);
        try {
          await run("-c", "core.editor=true", "revert", "--no-edit", sha);
        } catch (error) {
          throw await abortAndExplain(cwd, repo, gitDir, "revert", "Revert 提交", sha, error);
        }
        return "已创建反向提交以 Revert " + sha.slice(0, 9);
      }
      const { drop } = actions;
      if (!drop.enabled) throw new Error(drop.reason);
      const { parent, subsequentCount } = drop;
      if (sha === repo.head) {
        await run(
          "switch",
          "--no-overwrite-ignore",
          "--no-guess",
          "--no-recurse-submodules",
          "-C",
          repo.branch,
          parent,
        );
        return "已删除提交 " + sha.slice(0, 9);
      }
      // Rebase can overwrite ignored paths even when a later commit deletes them again.
      const deleted = await git(cwd, [
        "log",
        "--format=",
        "--no-renames",
        "--diff-filter=D",
        "--name-only",
        "-z",
        parent + ".." + repo.head,
        "--",
      ]);
      if (deleted) {
        const others = await git(cwd, [
          "ls-files",
          "--others",
          "--directory",
          "--no-empty-directory",
          "-z",
        ]);
        const paths = (raw) =>
          (process.platform === "win32" ? raw.toLowerCase() : raw).split("\0").filter(Boolean);
        const local = new Set(paths(others).map((path) => path.replace(/\/$/, "")));
        const removed = new Set(paths(deleted));
        const overlaps = (files, targets) => {
          for (let path of files) {
            while (path) {
              if (targets.has(path)) return true;
              path = path.substring(0, path.lastIndexOf("/"));
            }
          }
        };
        if (overlaps(local, removed) || overlaps(removed, local))
          throw new Error("重放可能覆盖未跟踪或被忽略的文件，请先移走相关文件。");
      }
      const rebase = (empty) =>
        run(
          "-c",
          "core.editor=true",
          "-c",
          "rebase.updateRefs=false",
          "rebase",
          "--no-autostash",
          "--empty=" + empty,
          "--onto",
          parent,
          sha,
        );
      try {
        await rebase("stop").catch((error) => {
          if (!/unrecognized empty type|invalid value for .*empty/i.test(error.stderr)) throw error;
          return rebase("ask");
        });
      } catch (error) {
        throw await abortAndExplain(cwd, repo, gitDir, "rebase", "删除提交", sha, error);
      }
      return "已删除提交 " + sha.slice(0, 9) + "，并保留了后续 " + subsequentCount + " 个提交";
    }
    if (op === "create" && params.kind === "commit") {
      const { repo, actions } = await inspectCommitTarget(cwd, params, sha);
      if (!repo.head) throw new Error("当前仓库还没有提交。");
      if (!actions.create.enabled) throw new Error(actions.create.reason);
      if (typeof name !== "string" || !name || name.startsWith("-") || name === "HEAD")
        throw new Error("请填写有效的本地分支名。");
      if ((await git(cwd, ["check-ref-format", "--branch", name])).trimEnd() !== name)
        throw new Error("请直接填写分支名。");
      await run(
        "switch",
        "--no-overwrite-ignore",
        "--no-guess",
        "--no-recurse-submodules",
        "--no-track",
        "-c",
        name,
        "--",
        sha,
      );
      return "已从 " + sha.slice(0, 9) + " 创建并切换到 " + name;
    }

    const repo = await repository(cwd);
    checkRepo(repo, params);
    if (op === "merge-abort") {
      if (repo.inProgress !== "merge" || (params.mergeHead && repo.mergeInfo.head !== params.mergeHead))
        throw new Error("进行中的合并已改变，请刷新后重试。");
      await run("merge", "--abort");
      return "已中止合并，仓库已恢复到合并前状态";
    }
    if (op === "fetch") {
      await run("fetch", "--all", "--no-recurse-submodules");
      return "已更新远程分支";
    }
    if (op === "delete-branch") {
      const target = repo.refs.find((r) => r.kind === "heads" && r.name === params.ref);
      if (!target || target.sha !== params.sha) throw new Error("目标分支已变化，请刷新后重试。");
      if (target.name === repo.branch) throw new Error("不能删除当前检出的分支。");
      if (target.worktree) throw new Error("该分支已在其他工作树中使用：" + target.worktree);
      await run("branch", params.force ? "-D" : "-d", "--", target.name);
      return "已删除本地分支 " + target.name + "（" + target.sha.slice(0, 9) + "）";
    }
    if (!repo.head) throw new Error("当前仓库还没有提交。");
    if (op === "switch" || op === "create") {
      const start = repo.refs.find((r) => r.kind === params.kind && r.name === params.ref);
      if (params.ref && (!start || start.sha !== params.sha))
        throw new Error("目标分支已变化，请刷新后重试。");
      const startSha = start?.sha ?? repo.head;
      const args = ["switch", "--no-overwrite-ignore", "--no-guess", "--no-recurse-submodules"];
      if (op === "switch" && start?.kind === "heads") {
        if (start.worktree) throw new Error("分支已在工作树中使用：" + start.worktree);
        await run(...args, "--", start.name);
        return "已切换到 " + start.name;
      }
      if (typeof name !== "string" || !name || name.startsWith("-") || name === "HEAD")
        throw new Error("请填写有效的本地分支名。");
      if ((await git(cwd, ["check-ref-format", "--branch", name])).trimEnd() !== name)
        throw new Error("请直接填写分支名。");
      if (op === "switch") {
        if (start?.kind !== "remotes") throw new Error("请选择远程分支。");
        await run(...args, "--track", "-c", name, "--", "refs/remotes/" + start.name);
      } else {
        await run(...args, "--no-track", "-c", name, "--", startSha);
      }
      return "已创建并切换到 " + name;
    }

    const { tip, name: tracking } = destination(repo, params);
    if (op === "pull" && repo.upstream) {
      await run(
        "pull",
        "--ff-only",
        "--no-rebase",
        "--no-autostash",
        "--no-recurse-submodules",
        "--",
        remote,
        target,
      );
      return "已拉取 " + tracking;
    }
    if (op !== "push" || (tip ?? null) !== params.tip || !!repo.upstream !== params.tracked)
      throw new Error("推送目标已变化，请重新预览。");
    const urls = await git(cwd, ["remote", "get-url", "--push", "--all", "--", remote]);
    if (urls.trim().includes("\n")) throw new Error("该远端配置了多个推送地址，请在终端确认。");
    // Pin the source to the exact commit that was reviewed, even if another client commits.
    await run(
      "push",
      "--porcelain",
      "--no-follow-tags",
      "--no-recurse-submodules",
      "--",
      remote,
      repo.head + ":" + target,
    );
    if (!repo.upstream) {
      try {
        await git(cwd, ["branch", "--set-upstream-to=refs/remotes/" + tracking, "--", repo.branch]);
      } catch {
        throw new Error("已推送到 " + tracking + "，但未能建立跟踪关系，请检查本地分支。");
      }
    }
    return "已推送到 " + tracking;
  }

  // Host RPC has a 10s deadline. Keep network operations alive across short status calls.
  return {
    preview,
    mergePreview,
    commitActions,
    amendInfo,
    recentMessages,
    stage,
    unstage,
    discard,
    rollback,
    async operate(cwd, params) {
      const { commonDir: common } = await repositoryDirs(cwd);
      if (busy.has(common)) {
        if (params.silent && params.op === "fetch") return null;
        throw new Error("当前仓库有 Git 操作正在进行。");
      }
      busy.add(common);
      const id = randomUUID();
      const job = { cwd, message: null, error: null };
      jobs.set(id, job);
      execute(cwd, params)
        .then(
          (message) => (job.message = message),
          (error) => (job.error = explain(error)),
        )
        .finally(() => {
          invalidateRepoCache(cwd);
          busy.delete(common);
          setTimeout(() => jobs.delete(id), 60000).unref();
        });
      return id;
    },
    progress(cwd, { id }) {
      const job = jobs.get(id);
      if (!job || job.cwd !== cwd) throw new Error("操作状态已失效，请刷新仓库。");
      return { message: job.message, error: job.error };
    },
  };
}
