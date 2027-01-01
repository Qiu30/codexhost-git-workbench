import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { crc32 } from "node:zlib";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { access, lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { syncOperations } from "./sync.mjs";
import { aiCommitOperations } from "./ai-commit.mjs";

const run = promisify(execFile);
const pageSize = 100;
const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const refsFormat =
  "%(refname)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(symref)%00%(upstream)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(worktreepath)";
const progressMarkers = [
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["BISECT_LOG", "bisect"],
];

async function inProgressState(gitDir) {
  const checks = await Promise.all(
    progressMarkers.map(([file, kind]) =>
      access(join(gitDir, file)).then(
        () => kind,
        () => null,
      ),
    ),
  );
  return checks.find(Boolean) ?? null;
}

async function git(
  cwd,
  args,
  allowMissing = false,
  encoding = "utf8",
  timeout = 15000,
  input,
) {
  try {
    const job = run(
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
    if (input === undefined) return (await job).stdout;
    const chunks = typeof input === "function" ? input(job.child.stdout) : [input];
    const [{ stdout }] = await Promise.all([job, pipeline(chunks, job.child.stdin)]);
    return stdout;
  } catch (error) {
    if (allowMissing && error.code === 1) return "";
    if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
      throw new Error("Git 输出超过 16 MiB，请缩小查询范围");
    throw error;
  }
}

const dirCache = new Map();
const repoCache = new Map();
let lastRoot;

async function hasPath(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function isCachedDirValid(cwd, info) {
  if (!(await hasPath(join(info.gitDir, "HEAD")))) return false;
  let cur = resolve(cwd);
  const root = resolve(info.root);
  while (cur !== root) {
    if (await hasPath(join(cur, ".git"))) return false;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return true;
}

async function repositoryDirs(cwd, force = false) {
  const cached = !force && dirCache.get(cwd);
  if (cached && (await isCachedDirValid(cwd, cached))) {
    lastRoot = cached.root;
    return cached;
  }
  const [root, rawGitDir, rawCommonDir] = (
    await git(cwd, ["rev-parse", "--show-toplevel", "--git-dir", "--git-common-dir"])
  )
    .trimEnd()
    .split("\n");
  const info = {
    root,
    gitDir: resolve(cwd, rawGitDir),
    commonDir: resolve(cwd, rawCommonDir),
  };
  if (dirCache.size >= 16) dirCache.delete(dirCache.keys().next().value);
  dirCache.set(cwd, info);
  dirCache.set(root, info);
  lastRoot = root;
  return info;
}
async function repositoryRoot(cwd) {
  return (await repositoryDirs(cwd)).root;
}

function invalidateRepoCache(cwd) {
  const cached = dirCache.get(cwd);
  repoCache.delete(cached?.root ?? cwd);
}

function parsePorcelainV2(raw) {
  const tokens = raw.split("\0");
  let head = "";
  let branch = "";
  let upstreamName = "";
  let ab = null;
  let staged = false;
  let unstaged = false;
  let conflicts = 0;
  let changeCount = 0;
  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.startsWith("# ")) {
      if (entry.startsWith("# branch.oid ")) {
        const oid = entry.slice(13);
        head = oid === "(initial)" ? "" : oid;
      } else if (entry.startsWith("# branch.head ")) {
        const name = entry.slice(14);
        branch = name === "(detached)" ? "" : name;
      } else if (entry.startsWith("# branch.upstream ")) {
        upstreamName = entry.slice(18);
      } else if (entry.startsWith("# branch.ab ")) {
        const match = /^# branch\.ab \+(\d+) -(\d+)$/.exec(entry);
        if (match) ab = { ahead: Number(match[1]), behind: Number(match[2]) };
      }
      continue;
    }
    const kind = entry[0];
    if (kind === "1" || kind === "2") {
      changeCount++;
      const xy = entry.slice(2, 4);
      if (xy[0] !== ".") staged = true;
      if (xy[1] !== ".") unstaged = true;
      if (kind === "2") i++;
    } else if (kind === "u") {
      changeCount++;
      conflicts++;
    } else if (kind === "?") {
      changeCount++;
    }
  }
  return { head, branch, upstreamName, ab, staged, unstaged, conflicts, changeCount };
}

async function gitMetaStamp(gitDir, commonDir) {
  const parts = [];
  const statEntry = async (label, path) => {
    try {
      const s = await stat(path);
      parts.push(`${label}:${s.ino}:${s.size}:${s.mtimeMs}`);
    } catch {
      parts.push(`${label}:-`);
    }
  };
  let count = 0;
  async function walk(dir, prefix) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return true;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (++count > 500) return false;
      const full = join(dir, entry.name);
      const rel = prefix + "/" + entry.name;
      if (entry.isDirectory()) {
        if (!(await walk(full, rel))) return false;
      } else {
        await statEntry(rel, full);
      }
    }
    return true;
  }
  async function walkWorktrees() {
    let entries;
    try {
      entries = await readdir(join(commonDir, "worktrees"), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        await statEntry("wt/" + entry.name, join(commonDir, "worktrees", entry.name, "HEAD"));
      }
    }
  }
  const [headRaw, inProgress, okH, okR, okT] = await Promise.all([
    readFile(join(gitDir, "HEAD"), "utf8").catch(() => null),
    inProgressState(gitDir),
    walk(join(commonDir, "refs/heads"), "h"),
    walk(join(commonDir, "refs/remotes"), "r"),
    walk(join(commonDir, "refs/tags"), "t"),
    walkWorktrees(),
    statEntry("packed", join(commonDir, "packed-refs")),
    statEntry("config", join(commonDir, "config")),
    statEntry("reftable", join(commonDir, "reftable/tables.list")),
  ]);
  if (headRaw === null || !okH || !okR || !okT) return null;
  parts.push("HEAD:" + headRaw.trim(), "prog:" + (inProgress ?? ""));
  parts.sort();
  return parts.join("\n");
}

async function buildRepository({ root, gitDir }, status, rawRefs, names, inProgress) {
  const { head, branch, upstreamName, ab } = status;
  const branchRef = branch ? "refs/heads/" + branch : "";
  const refs = [];
  let upstream = null;
  for (const line of rawRefs.split("\n")) {
    if (!line) continue;
    const [ref, oid, type, peeled, peeledType, symref, tracking, remote, target, worktree] =
      line.split("\0");
    if (symref || (type !== "commit" && peeledType !== "commit")) continue;
    const [, kind, ...parts] = ref.split("/");
    refs.push({ kind, name: parts.join("/"), sha: peeled || oid, worktree, tracking });
    if (ref === branchRef && tracking) {
      upstream = { name: tracking.replace(/^refs\/remotes\//, ""), remote, target };
    }
  }
  const tip = upstream && refs.find((ref) => ref.kind === "remotes" && ref.name === upstream.name);
  if (tip && head) {
    let ahead, behind;
    if (ab && upstreamName === upstream.name) {
      ({ ahead, behind } = ab);
    } else {
      const counts = await git(root, [
        "rev-list",
        "--left-right",
        "--count",
        head + "..." + tip.sha,
        "--",
      ]);
      [ahead, behind] = counts.trim().split(/\s+/).map(Number);
    }
    Object.assign(upstream, { sha: tip.sha, ahead, behind });
  }
  let mergeInfo = null;
  if (inProgress === "merge") {
    const [source, message] = await Promise.all(
      ["MERGE_HEAD", "MERGE_MSG"].map((name) =>
        readFile(join(gitDir, name), "utf8").catch((error) => {
          if (error.code === "ENOENT") return "";
          throw error;
        }),
      ),
    );
    mergeInfo = { head: source.trim().slice(0, 9), message: message.split(/\r?\n/, 1)[0], conflicts: status.conflicts };
  }
  return {
    root,
    name: basename(root),
    head,
    branch,
    refs,
    remotes: names.trim().split("\n").filter(Boolean),
    upstream,
    inProgress,
    mergeInfo,
    refsSig: createHash("sha256")
      .update([head, branchRef, rawRefs, names, inProgress, JSON.stringify(mergeInfo)].join("\0"))
      .digest("hex"),
  };
}

async function loadRepository(dirs, statusPromise, preStamp) {
  const { root, gitDir, commonDir } = dirs;
  // Snapshot .git metadata before querying refs so concurrent writes can only trigger a safe re-read.
  const metaStamp = preStamp !== undefined ? preStamp : await gitMetaStamp(gitDir, commonDir);
  const [statusRaw, rawRefs, names, inProgress] = await Promise.all([
    statusPromise ??
      git(root, ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", "--untracked-files=no"]),
    git(root, [
      "for-each-ref",
      "--sort=refname",
      "--format=" + refsFormat,
      "refs/heads",
      "refs/remotes",
      "refs/tags",
    ]),
    git(root, ["remote"]),
    inProgressState(gitDir),
  ]);
  const status = parsePorcelainV2(statusRaw);
  const repo = await buildRepository(dirs, status, rawRefs, names, inProgress);
  if (metaStamp && !repo.mergeInfo) {
    if (repoCache.size >= 8) repoCache.delete(repoCache.keys().next().value);
    repoCache.set(root, { metaStamp, repo });
  } else {
    repoCache.delete(root);
  }
  return { repo, status };
}

async function repositorySnapshot(cwd, { force = false } = {}) {
  let dirs;
  try {
    dirs = await repositoryDirs(cwd, force);
  } catch (error) {
    if (error.stderr?.includes("not a git repository")) return { repo: null };
    throw error;
  }
  return loadRepository(dirs);
}

async function repository(cwd, options) {
  return (await repositorySnapshot(cwd, options)).repo;
}

async function refresh(cwd, { refsSig, countChanges = true } = {}) {
  let dirs;
  try {
    dirs = await repositoryDirs(cwd);
  } catch (error) {
    if (error.stderr?.includes("not a git repository")) return null;
    throw error;
  }
  const statusPromise = countChanges
    ? git(dirs.root, [
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--no-renames",
        "--untracked-files=normal",
      ])
    : null;
  const stampPromise = gitMetaStamp(dirs.gitDir, dirs.commonDir);
  const [metaStamp, statusRaw] = await Promise.all([stampPromise, statusPromise]);
  const status = statusRaw !== null ? parsePorcelainV2(statusRaw) : null;
  const cached = repoCache.get(dirs.root);
  const statusMatchesCache =
    !status ||
    (cached &&
      cached.repo.head === status.head &&
      cached.repo.branch === status.branch &&
      (cached.repo.upstream?.ahead ?? null) === (status.ab?.ahead ?? null) &&
      (cached.repo.upstream?.behind ?? null) === (status.ab?.behind ?? null));
  if (
    cached &&
    metaStamp &&
    cached.metaStamp === metaStamp &&
    statusMatchesCache &&
    cached.repo.refsSig === refsSig
  ) {
    return {
      root: dirs.root,
      unchanged: true,
      ...(status ? { changeCount: status.changeCount } : {}),
    };
  }
  const { repo, status: loadedStatus } = await loadRepository(
    dirs,
    statusRaw !== null ? Promise.resolve(statusRaw) : null,
    metaStamp,
  );
  return {
    root: dirs.root,
    unchanged: repo.refsSig === refsSig,
    ...(repo.refsSig === refsSig ? {} : { repo }),
    ...(countChanges ? { changeCount: loadedStatus.changeCount } : {}),
  };
}

async function history(cwd, { tip, head, query, author, skip, exclude, limit = pageSize }) {
  if (
    (tip && !oidPattern.test(tip)) ||
    (exclude && !oidPattern.test(exclude)) ||
    (head && !oidPattern.test(head)) ||
    !Number.isSafeInteger(skip) ||
    skip < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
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
    "--max-count=" + (limit + 1),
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
  return { commits: commits.slice(0, limit), more: commits.length > limit };
}

// Only retain the most recently displayed lists. Object IDs stay in the backend.
let lastCommit, lastChanges;
const blobs = Symbol("blobs");

async function commit(cwd, { sha }) {
  if (!oidPattern.test(sha)) throw new Error("提交 ID 无效");
  if (lastCommit?.cwd === cwd && lastCommit.detail.sha === sha) return lastCommit.detail;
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
  const detail = {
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
  lastCommit = { cwd, detail };
  return detail;
}

const remergeArgs = ["show", "--remerge-diff", "--format=", "--no-color", "--no-ext-diff", "--no-textconv"];

async function mergeIncluded(cwd, { head, source, prevHead }) {
  if (!oidPattern.test(head) || !oidPattern.test(prevHead) ||
      !(oidPattern.test(source) || /^[a-f0-9]{9}$/.test(source)))
    throw new Error("提交 ID 无效");
  // Verify a real merge commit (not reachable from prevHead or source) integrates both prevHead and source.
  const merges = (
    await git(cwd, ["rev-list", "--merges", "--max-count=20", head, "^" + prevHead, "^" + source, "--"])
  )
    .trim()
    .split("\n")
    .filter(Boolean);
  for (const mergeSha of merges) {
    if (!(await git(cwd, ["rev-list", "--max-count=1", source, prevHead, "^" + mergeSha, "--"])))
      return true;
  }
  return false;
}

async function remerge(cwd, { sha }) {
  if (typeof sha !== "string" || !oidPattern.test(sha)) throw new Error("提交 ID 无效");
  const detail = await commit(cwd, { sha });
  if (detail.parents.length < 2) throw new Error("请选择合并提交。");
  // Git can only reconstruct a two-parent merge.
  const unsupported = { supported: false, files: [], total: 0 };
  if (detail.parents.length > 2) return unsupported;
  let raw;
  try {
    raw = await git(cwd, [...remergeArgs, "--numstat", "-z", sha, "--"]);
  } catch (error) {
    if (/(?:unknown|unrecognized|unsupported|invalid).*remerge-diff/i.test(error.stderr))
      return unsupported;
    throw error;
  }
  const fields = raw.split("\0");
  const files = [];
  let added = 0, removed = 0;
  for (let i = 0; i < fields.length - 1; i++) {
    const [plus, minus, ...name] = fields[i].split("\t");
    let path = name.join("\t");
    let oldPath;
    if (!path) {
      // -z encodes a rename as an empty name followed by two NUL-delimited paths.
      oldPath = fields[i + 1];
      path = fields[i + 2];
      i += 2;
    }
    const binary = plus === "-";
    const file = {
      path,
      ...(oldPath ? { oldPath } : {}),
      status: oldPath ? "R" : "M",
      binary,
      added: binary ? 0 : Number(plus),
      removed: binary ? 0 : Number(minus),
    };
    files.push(file);
    added += file.added;
    removed += file.removed;
  }
  return { supported: true, files, total: files.length, added, removed };
}

async function changedFiles(cwd, args) {
  const fields = (
    await git(cwd, [
      ...args,
      "--raw",
      "--no-abbrev",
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
    const file = { path: fields[index++], status, oldPath, [blobs]: [raw[2], raw[3]] };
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

async function changeCount(cwd) {
  const status = await git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
  let count = 0;
  for (let i = 0; i < status.length; i++) {
    const renamed = /[RC]/.test(status.slice(i, i + 2));
    i = status.indexOf("\0", i);
    // With -z a rename or copy has a second path, not a second status entry.
    if (renamed) i = status.indexOf("\0", i + 1);
    count++;
  }
  return count;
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
  const files = [
    ...Array.from(conflicts, (path) => ({ path, status: "U", scope: "conflict" })),
    ...group(working, "working"),
    ...group(staged, "staged"),
  ];
  lastChanges = { cwd, files: files.slice(0, 3000) };
  return files;
}

function peekUntracked(cwd, limit) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      "git",
      [
        "--no-pager",
        "--no-optional-locks",
        "--literal-pathspecs",
        "ls-files",
        "--others",
        "--exclude-standard",
        "-z",
      ],
      {
        cwd,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" },
      },
    );
    const paths = [];
    let carry = Buffer.alloc(0);
    let stderr = "";
    let settled = false;
    let aborted = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      aborted = true;
      child.stdout.destroy();
      child.kill();
      finish(reject, new Error("读取未跟踪文件超时"));
    }, 15000);
    timer.unref?.();

    child.stdout.on("error", () => {});
    child.stdout.on("data", (chunk) => {
      if (settled) return;
      const buf = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let start = 0;
      let nul;
      while ((nul = buf.indexOf(0, start)) !== -1) {
        paths.push(buf.subarray(start, nul).toString("utf8"));
        start = nul + 1;
        if (paths.length > limit) {
          aborted = true;
          child.stdout.destroy();
          child.kill();
          finish(resolve, { total: null, count: null, capped: true, limit, paths: [] });
          return;
        }
      }
      carry = start < buf.length ? buf.subarray(start) : Buffer.alloc(0);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 4096) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish(reject, err));
    child.on("close", (code) => {
      if (aborted) return;
      if (code === 0) {
        finish(resolve, { total: paths.length, count: paths.length, capped: false, paths });
      } else {
        finish(reject, new Error(stderr.trim() || "读取未跟踪文件失败"));
      }
    });
  });
}

async function untracked(cwd, { limit = 0, skip = 0, query = "", peek = 0 }) {
  if (
    !Number.isInteger(limit) ||
    limit < 0 ||
    limit > 500 ||
    !Number.isInteger(peek) ||
    peek < 0 ||
    peek > 500 ||
    !Number.isSafeInteger(skip) ||
    skip < 0 ||
    typeof query !== "string"
  )
    throw new Error("未跟踪文件查询参数无效");
  if (peek > 0 && !query && !skip) return peekUntracked(cwd, peek);
  const output = await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!limit && !query) {
    let total = 0;
    for (let i = output.indexOf("\0"); i !== -1; i = output.indexOf("\0", i + 1)) total++;
    return { total, count: total, capped: false, paths: [] };
  }
  const names = output.split("\0");
  names.pop();
  const needle = query.toLowerCase();
  const matches = needle ? names.filter((name) => name.toLowerCase().includes(needle)) : names;
  return {
    total: names.length,
    count: matches.length,
    capped: false,
    paths: matches.slice(skip, skip + limit),
  };
}

const maxBytes = 384 * 1024;
class PreviewUnavailable extends Error {}
const sizeHint = "文件过大，暂不预览（单侧最多 384 KiB 或 6,000 行）";

async function workingBytes(root, path) {
  const name = join(root, path);
  const stat = await lstat(name);
  if (!stat.isFile()) throw new PreviewUnavailable("不预览符号链接或特殊文件");
  if (stat.size > maxBytes) throw new PreviewUnavailable(sizeHint);
  const rel = relative(await realpath(root), await realpath(name));
  if (isAbsolute(rel) || rel.startsWith(".." + sep)) throw new Error("文件不在仓库内");
  return readFile(name);
}

// Check both sizes before requesting content, using one short-lived Git process per preview.
async function readBlobs(root, specs) {
  if (!specs.length) return [];
  const objects = [];
  let offset = 0;
  async function* commands(stdout) {
    yield specs.map((spec) => "info " + spec + "\0").join("");
    let header = "";
    for await (const chunk of stdout.iterator({ destroyOnReturn: false })) {
      header += chunk.toString("ascii");
      if (header.split("\n").length > specs.length) break;
    }
    offset = header.length;
    for (const row of header.trimEnd().split("\n")) {
      const [oid, type, size] = row.split(" ");
      if (type !== "blob" || !oidPattern.test(oid))
        throw new PreviewUnavailable("文件状态已改变，请刷新变更列表");
      if (Number(size) > maxBytes) throw new PreviewUnavailable(sizeHint);
      objects.push({ oid, size: Number(size) });
    }
    // Pin each resolved object so an index update cannot bypass the size check.
    yield objects.map(({ oid }) => "contents " + oid + "\0").join("");
  }
  const data = await git(root, ["cat-file", "--batch-command", "-z"], false, "buffer", 15000, commands);
  return objects.map(({ oid, size }) => {
    const start = data.indexOf(10, offset) + 1;
    offset = start + size + 1;
    return { oid, bytes: data.subarray(start, start + size) };
  });
}

function textVersion(path, bytes) {
  if (!bytes) return null;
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

async function annotate(root, version, lines, commits, noHistory) {
  if (!lines.length) return [];
  if (noHistory) return lines.map(([start, end]) => [start, end - start + 1, null]);
  const { rev, path } = version;
  const local = rev === "" || rev === "working";
  const spans = lines.flatMap(([start, end]) => ["-L", start + "," + end]);
  // Preserve CRLF and distinguish the index from the worktree. Committed sides need no blob read.
  let input;
  if (rev === "working") {
    input = await workingBytes(root, path);
    if (crc32(input) !== version.checksum) throw new Error("文件内容已改变，请刷新差异");
  } else if (rev === "") {
    const [index] = await readBlobs(root, [":" + path]);
    if (index.oid !== version.oid) throw new Error("暂存内容已改变，请刷新差异");
    input = index.bytes;
  }
  const raw = await git(
    root,
    ["blame", "--incremental", ...spans, ...(local ? ["--contents", "-"] : [rev]), "--", path],
    false,
    "utf8",
    15000,
    input,
  );
  const ranges = [];
  let commit;
  for (const line of raw.split("\n")) {
    const header = /^([a-f0-9]{40}|[a-f0-9]{64}) \d+ (\d+) (\d+)$/.exec(line);
    if (header) {
      const [, sha, start, count] = header;
      const saved = !/^0+$/.test(sha);
      ranges.push([Number(start), Number(count), saved ? sha : null]);
      commit = saved ? (commits[sha] ??= {}) : null;
    } else if (commit) {
      if (line.startsWith("author ")) commit.author = line.slice(7);
      if (line.startsWith("author-time ")) commit.time = Number(line.slice(12));
      if (line.startsWith("summary ")) commit.summary = line.slice(8);
    }
  }
  return ranges;
}

// A later hunk expansion reuses the validated paths without retaining blobs or rescanning the repo.
const previews = new Map();

async function diff(cwd, { sha, scope, path, oldPath: priorPath, previous, refresh }) {
  if (typeof path !== "string" || !path || path.includes("\0")) throw new Error("文件路径无效");
  const root = cwd === lastRoot ? cwd : await repositoryRoot(cwd);
  if (scope === "remerge") {
    if (typeof sha !== "string" || !oidPattern.test(sha)) throw new Error("提交 ID 无效");
    const safePath = (p) => typeof p === "string" && p && !p.includes("\0") && !isAbsolute(p) && !p.split(/[\\/]/).includes("..");
    if (!safePath(path) || (priorPath !== undefined && !safePath(priorPath))) throw new Error("文件路径无效");
    const specs = priorPath && priorPath !== path ? [priorPath, path] : [path];
    try {
      const bytes = await git(root, [...remergeArgs, "--unified=3", sha, "--", ...specs], false, "buffer");
      if (!bytes.length) return { notice: "该文件在此次合并中无冲突解决差异" };
      if (bytes.length > maxBytes) return { notice: sizeHint };
      const patch = textVersion(path, bytes).contents;
      return { patch, label: "冲突现场 → " + sha.slice(0, 9), ...(priorPath ? { oldPath: priorPath } : {}) };
    } catch (error) {
      if (error instanceof PreviewUnavailable) return { notice: error.message };
      throw error;
    }
  }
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
    const match = (f) => f.scope === scope && f.path === path;
    if (!refresh && lastChanges?.cwd === root) file = lastChanges.files.find(match);
    if (!file) file = (await changes(root)).find(match);
    before = scope === "staged" ? "HEAD" : "";
    after = scope === "staged" ? "" : "working";
  }
  if (!file) return { notice: "文件状态已改变，请刷新变更列表" };
  if (file.submodule) return { notice: "子模块引用变更，请在子模块仓库中查看" };
  if (file.binary) return { notice: "二进制文件，无法显示文本差异" };
  if (file.status === "U") return { notice: "文件存在合并冲突，请在编辑器中检查冲突标记" };
  const original = file.status === "A" ? null : before;
  const updated = file.status === "D" ? null : after;
  const oldPath = file.oldPath ?? path;
  try {
    const [oldId, newId] = file[blobs] ?? [];
    const leftId = original === null ? undefined : oldId;
    const rightId = updated === null || updated === "working" ? undefined : newId;
    const disk = updated === "working" ? await workingBytes(root, path) : null;
    const checksum = disk && crc32(disk);
    const prior = previews.get(previous);
    // Reuse only after a fresh scan. Direct file opens resolve HEAD and the index live.
    if (
      prior?.cwd === cwd && prior.scope === scope && prior.file !== file &&
      prior.file.path === path && prior.file.oldPath === file.oldPath &&
      prior.file.status === file.status && prior.sha === sha &&
      prior.before?.oid === leftId && prior.after?.oid === rightId &&
      (!disk || prior.after?.checksum === checksum)
    ) {
      prior.file = file;
      return { unchanged: true };
    }
    const specs = [];
    if (leftId) specs.push(scope === "commit" ? leftId : original + ":" + oldPath);
    if (rightId) specs.push(scope === "commit" ? rightId : updated + ":" + path);
    const objects = await readBlobs(root, specs);
    const left = leftId ? objects.shift() : null;
    const right = rightId ? objects.shift() : null;
    const oldFile = textVersion(oldPath, left?.bytes);
    const newFile = textVersion(path, right?.bytes ?? disk);
    const preview = randomUUID();
    if (previews.size >= 16) previews.delete(previews.keys().next().value);
    previews.set(preview, {
      cwd,
      root,
      scope,
      file,
      sha,
      before: left && { rev: original, path: oldPath, oid: left.oid },
      after: newFile && { rev: updated, path, oid: right?.oid, checksum },
    });
    return {
      preview,
      oldFile,
      newFile,
      status: file.status,
      base: before || null,
    };
  } catch (error) {
    if (error instanceof PreviewUnavailable) return { notice: error.message };
    throw error;
  }
}

async function blame(cwd, { preview, lines }) {
  const source = previews.get(preview);
  if (!source || cwd !== source.cwd) return { notice: "差异预览已过期，请刷新差异" };
  for (const side of ["before", "after"]) {
    const spans = lines?.[side];
    if (!Array.isArray(spans) || (!source[side] && spans.length))
      throw new Error("Blame 版本无效");
    let last = 0;
    for (const span of spans) {
      if (
        !Array.isArray(span) || span.length !== 2 || !span.every(Number.isInteger) ||
        span[0] <= last || span[1] < span[0] || span[1] > 6000
      )
        throw new Error("Blame 行范围无效");
      last = span[1];
    }
  }
  const { root, scope } = source;
  const commits = {};
  const noHistory =
    scope === "untracked" ||
    (scope !== "commit" && !(await git(root, ["rev-parse", "--verify", "--quiet", "HEAD"], true)));
  const [before, after] = await Promise.all([
    annotate(root, source.before, lines.before, commits, noHistory),
    annotate(root, source.after, lines.after, commits, noHistory),
  ]);
  return { before, after, commits };
}

export function activate(ctx) {
  for (const [name, method] of Object.entries({
    ...syncOperations(git, repository, inProgressState, {
      repositorySnapshot,
      repositoryDirs,
      parsePorcelainV2,
      invalidateRepoCache,
    }),
    ...aiCommitOperations(git, repositoryDirs),
    repository,
    refresh,
    history,
    commit,
    mergeIncluded,
    remerge,
    changeCount,
    changes,
    untracked,
    diff,
    blame,
  })) {
    ctx.handle(name, (params) => {
      if (!isAbsolute(params.cwd)) throw new Error("需要本地绝对路径");
      return method(params.cwd, params);
    });
  }
}
