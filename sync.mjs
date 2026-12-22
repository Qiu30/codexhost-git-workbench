import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

function explain(error) {
  if (error.killed) return "Git 操作超时，请先 Fetch 核实远端状态。";
  if (!error.cmd) return error.message;
  const message = error.stderr + "\n" + error.stdout;
  if (/would be overwritten|would be removed|local changes to/i.test(message))
    return "本地文件会被覆盖。请先处理本地变更，再重试。";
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
  if (/already checked out|already used by worktree/i.test(message))
    return "该分支已在其他工作树中使用。";
  if (/already exists|cannot lock ref/i.test(message))
    return "分支已存在或引用被占用，请刷新后重试。";
  if (/invalid branch name|not a valid branch name/i.test(message))
    return "分支名无效，请检查名称。";
  if (/rejected|hook declined/i.test(message)) return "推送被拒绝，请检查分支保护规则和提交权限。";
  return "Git 操作失败（" + error.code + "），请在终端检查仓库状态。";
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

export function syncOperations(git, repository) {
  const busy = new Set();
  const jobs = new Map();

  async function preview(cwd, params) {
    const repo = await repository(cwd);
    checkRepo(repo, params);
    const { name, tip } = destination(repo, params);
    const range = tip ? [repo.head, "^" + tip] : [repo.head, "--not", "--remotes=" + params.remote];
    const [raw, total] = await Promise.all([
      git(cwd, [
        "log",
        "--no-decorate",
        "--max-count=100",
        "-z",
        "--format=%H%x00%s",
        ...range,
        "--",
      ]),
      git(cwd, ["rev-list", "--count", ...range, "--"]),
    ]);
    const fields = raw.split("\0");
    const commits = [];
    for (let i = 0; i + 1 < fields.length; i += 2)
      commits.push({ sha: fields[i], subject: fields[i + 1] });
    return {
      name,
      tip: tip ?? null,
      commits,
      total: Number(total),
      behind: repo.upstream?.behind ?? 0,
    };
  }

  async function execute(cwd, params) {
    const repo = await repository(cwd);
    checkRepo(repo, params);
    const { op, name, remote, target } = params;
    const run = (...args) => git(cwd, args, false, "utf8", 120000);
    if (op === "fetch") {
      await run("fetch", "--all", "--no-recurse-submodules");
      return "已更新远程分支";
    }
    if (!repo.head) throw new Error("当前仓库还没有提交。");
    if (op === "switch" || op === "create") {
      const start = repo.refs.find((r) => r.kind === params.kind && r.name === params.ref);
      if (params.ref && (!start || start.sha !== params.sha))
        throw new Error("目标分支已变化，请刷新后重试。");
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
        await run(...args, "--no-track", "-c", name, "--", start?.sha ?? repo.head);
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
    async operate(cwd, params) {
      const common = resolve(cwd, (await git(cwd, ["rev-parse", "--git-common-dir"])).trimEnd());
      if (busy.has(common)) throw new Error("当前仓库有 Git 操作正在进行。");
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
