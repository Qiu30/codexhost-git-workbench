import { execFile } from "node:child_process";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { lstat, readFile, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { syncOperations } from "./sync.mjs";

const run = promisify(execFile);
const pageSize = 100;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function git(cwd, args, allowMissing = false, encoding = "utf8", timeout = 15000) {
  try {
    const { stdout } = await run(
      "git",
      [
        "--no-pager",
        "--no-optional-locks",
        "--literal-pathspecs",
        "-c",
        "log.showSignature=false",
        ...args,
      ],
      {
        cwd,
        encoding,
        timeout,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      },
    );
    return stdout;
  } catch (error) {
    if (allowMissing && error.code === 1) return "";
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new Error("Git 输出超过 16 MiB，请缩小查询范围");
    throw error;
  }
}

async function repository(cwd) {
  let root;
  try {
    root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trimEnd();
  } catch (error) {
    if (error.stderr?.includes("not a git repository")) return null;
    throw error;
  }
  const [head, branch, raw, names] = await Promise.all([
    git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], true),
    git(root, ["symbolic-ref", "--quiet", "HEAD"], true),
    git(root, [
      "for-each-ref",
      "--sort=refname",
      "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(worktreepath)",
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ]),
    git(root, ["remote"]),
  ]);
  const refs = [];
  let upstream = null;
  for (const line of raw.split("\n")) {
    if (!line) continue;
    const [ref, oid, type, peeled, peeledType, symref, tracking, remote, target, worktree] =
      line.split("\0");
    if (symref || (type !== "commit" && peeledType !== "commit")) continue;
    const [, kind, ...parts] = ref.split("/");
    refs.push({ kind, name: parts.join("/"), sha: peeled || oid, worktree, tracking });
    if (ref === branch.trim() && tracking) {
      upstream = { name: tracking.replace(/^refs\/remotes\//, ""), remote, target };
    }
  }
  const tip = upstream && refs.find((ref) => ref.kind === "remotes" && ref.name === upstream.name);
  if (tip && head) {
    const counts = await git(root, [
      "rev-list",
      "--left-right",
      "--count",
      head.trim() + "..." + tip.sha,
      "--",
    ]);
    const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
    Object.assign(upstream, { sha: tip.sha, ahead, behind });
  }
  return {
    root,
    name: basename(root),
    head: head.trim(),
    branch: branch.trim().replace(/^refs\/heads\//, ""),
    refs,
    remotes: names.trim().split("\n").filter(Boolean),
    upstream,
  };
}

async function history(cwd, { tip, head, query, author, skip, exclude }) {
  if (
    (tip && !oidPattern.test(tip)) ||
    (exclude && !oidPattern.test(exclude)) ||
    (head && !oidPattern.test(head)) ||
    !Number.isSafeInteger(skip) ||
    skip < 0 ||
    typeof query !== "string" ||
    typeof author !== "string"
  ) {
    throw new Error("历史查询参数无效");
  }
  const args = [
    "log",
    "--topo-order",
    "--no-decorate",
    "-z",
    "--format=%H%x00%P%x00%an%x00%at%x00%s",
    "--fixed-strings",
    "-i",
    "--skip=" + skip,
    "--max-count=" + (pageSize + 1),
  ];
  if (author) args.push("--author=" + author);
  if (/^[0-9a-f]{4,64}$/i.test(query)) {
    const sha = (
      await git(cwd, ["rev-parse", "--verify", "--quiet", query + "^{commit}"], true)
    ).trim();
    if (sha) {
      if (
        (tip && (await git(cwd, ["merge-base", sha, tip], true)).trim() !== sha) ||
        (exclude && (await git(cwd, ["merge-base", sha, exclude], true)).trim() === sha)
      ) {
        return { commits: [], more: false };
      }
      args.push("--no-walk", sha);
    } else args.push("--grep=" + query);
  } else if (query) args.push("--grep=" + query);
  if (!args.includes("--no-walk")) {
    if (tip) args.push(tip);
    else args.push("--branches", "--remotes", "--tags", ...(head ? [head] : []));
    if (exclude) args.push("^" + exclude);
  }
  const fields = (await git(cwd, [...args, "--"])).split("\0");
  const commits = [];
  for (let i = 0; i + 4 < fields.length; i += 5) {
    const [sha, parents, name, time, subject] = fields.slice(i, i + 5);
    commits.push({
      sha,
      parents: parents ? parents.split(" ") : [],
      author: name,
      time: Number(time),
      subject,
    });
  }
  return { commits: commits.slice(0, pageSize), more: commits.length > pageSize };
}

async function commit(cwd, { sha }) {
  if (!oidPattern.test(sha)) throw new Error("提交 ID 无效");
  const [parents, author, email, time, committer, committed, message] = (
    await git(cwd, [
      "show",
      "--no-patch",
      "--format=%P%x00%an%x00%ae%x00%at%x00%cn%x00%ct%x00%B",
      sha,
      "--",
    ])
  )
    .trimEnd()
    .split("\0");
  // Compare a merge with its first parent, even when viewing a filtered log.
  const base = parents.split(" ")[0];
  const files = await changedFiles(cwd, [
    "diff-tree",
    "-r",
    "--no-commit-id",
    "--root",
    ...(base ? [base] : []),
    sha,
  ]);
  return {
    sha,
    author,
    email,
    committer,
    time: Number(time),
    committed: Number(committed),
    message,
    parents: parents ? parents.split(" ") : [],
    files: files.slice(0, 3000),
    total: files.length,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
  };
}

async function changedFiles(cwd, args) {
  const fields = (
    await git(cwd, [
      ...args,
      "--raw",
      "--numstat",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
      "-C",
      "-z",
      "--",
    ])
  ).split("\0");
  let index = 0;
  const files = [];
  while (fields[index].startsWith(":")) {
    const raw = fields[index++].split(" ");
    const status = raw.at(-1)[0];
    const oldPath = "RC".includes(status) ? fields[index++] : null;
    const file = { path: fields[index++], status, oldPath };
    if (raw[0] === ":160000" || raw[1] === "160000") file.submodule = true;
    files.push(file);
  }
  for (const file of files) {
    const [plus, minus] = fields[index++].split("\t", 2);
    if (file.oldPath) index += 2;
    file.binary = plus === "-";
    file.added = file.binary ? 0 : Number(plus);
    file.removed = file.binary ? 0 : Number(minus);
  }
  return files;
}

async function changes(cwd) {
  const [staged, working, unresolved] = await Promise.all([
    changedFiles(cwd, ["diff", "--cached", "--diff-filter=u"]),
    changedFiles(cwd, ["diff", "--diff-filter=u"]),
    git(cwd, ["ls-files", "-u", "-z"]),
  ]);
  const conflicts = new Set(
    unresolved
      .split("\0")
      .filter(Boolean)
      .map((x) => x.slice(x.indexOf("\t") + 1)),
  );
  const group = (list, scope) =>
    list.filter((f) => !conflicts.has(f.path)).map((f) => ({ ...f, scope }));
  return [
    ...Array.from(conflicts, (path) => ({ path, status: "U", scope: "conflict" })),
    ...group(working, "working"),
    ...group(staged, "staged"),
  ];
}

async function untracked(cwd, { limit = 0, skip = 0, query = "" }) {
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 500 ||
    !Number.isSafeInteger(skip) ||
    skip < 0 ||
    typeof query !== "string"
  )
    throw new Error("未跟踪文件查询参数无效");
  const names = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0");
  names.pop();
  const needle = query.toLowerCase();
  const matches = needle ? names.filter((name) => name.toLowerCase().includes(needle)) : names;
  return { total: names.length, count: matches.length, paths: matches.slice(skip, skip + limit) };
}

const maxBytes = 384 * 1024;
class PreviewUnavailable extends Error {}
const sizeHint = "文件过大，暂不预览（单侧最多 384 KiB 或 6,000 行）";

async function readVersion(root, rev, path) {
  if (rev === null) return null;
  let bytes;
  if (rev === "working") {
    const name = join(root, path);
    const stat = await lstat(name);
    if (!stat.isFile()) throw new PreviewUnavailable("不预览符号链接或特殊文件");
    if (stat.size > maxBytes) throw new PreviewUnavailable(sizeHint);
    const rel = relative(await realpath(root), await realpath(name));
    if (isAbsolute(rel) || rel.startsWith(".." + sep)) throw new Error("文件不在仓库内");
    bytes = await readFile(name);
  } else {
    const spec = rev + ":" + path;
    if (Number(await git(root, ["cat-file", "-s", spec])) > maxBytes)
      throw new PreviewUnavailable(sizeHint);
    bytes = await git(root, ["cat-file", "blob", spec], false, "buffer");
  }
  if (bytes.includes(0)) throw new PreviewUnavailable("二进制文件，无法显示文本差异");
  const text = bytes.toString("utf8");
  if (text.includes("\uFFFD") && !Buffer.from(text).equals(bytes))
    throw new PreviewUnavailable("文件编码不是 UTF-8，无法预览");
  const contents = text.replaceAll("\r\n", "\n");
  const lines = contents.split("\n");
  if (lines.length - Number(contents.endsWith("\n")) > 6000) throw new PreviewUnavailable(sizeHint);
  if (lines.some((line) => line.length > 16000))
    throw new PreviewUnavailable("单行超过 16,000 个字符，暂不预览");
  return { name: path, contents };
}

async function diff(cwd, { sha, scope, path }) {
  if (typeof path !== "string" || !path || path.includes("\0")) throw new Error("文件路径无效");
  const root = (await git(cwd, ["rev-parse", "--show-toplevel"])).trimEnd();
  let file, before, after;
  if (scope === "commit") {
    const detail = await commit(root, { sha });
    file = detail.files.find((f) => f.path === path);
    before = detail.parents[0] ?? null;
    after = sha;
  } else if (scope === "untracked") {
    const name = await git(root, ["ls-files", "--others", "--exclude-standard", "-z", "--", path]);
    if (name === path + "\0") file = { status: "A", path };
    after = "working";
  } else {
    file = (await changes(root)).find((f) => f.scope === scope && f.path === path);
    before = scope === "staged" ? "HEAD" : "";
    after = scope === "staged" ? "" : "working";
  }
  if (!file) return { notice: "文件状态已改变，请刷新变更列表" };
  if (file.submodule) return { notice: "子模块引用变更，请在子模块仓库中查看" };
  if (file.binary) return { notice: "二进制文件，无法显示文本差异" };
  if (file.status === "U") return { notice: "文件存在合并冲突，请在编辑器中检查冲突标记" };
  try {
    const [oldFile, newFile] = await Promise.all([
      readVersion(root, file.status === "A" ? null : before, file.oldPath ?? path),
      readVersion(root, file.status === "D" ? null : after, path),
    ]);
    return { oldFile, newFile, status: file.status, base: before || null };
  } catch (error) {
    if (error instanceof PreviewUnavailable) return { notice: error.message };
    throw error;
  }
}

export function activate(ctx) {
  for (const [name, method] of Object.entries({
    ...syncOperations(git, repository),
    repository,
    history,
    commit,
    changes,
    untracked,
    diff,
  })) {
    ctx.handle(name, (params) => {
      if (!isAbsolute(params.cwd)) throw new Error("需要本地绝对路径");
      return method(params.cwd, params);
    });
  }
}
