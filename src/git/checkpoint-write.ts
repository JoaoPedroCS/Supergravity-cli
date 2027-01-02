import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExpectedDiskState, RestorePreviewFile } from "./checkpoint-restore.js";

function verifyTarget(target: string, expected: ExpectedDiskState, maxBytes: number) {
  const st = fs.lstatSync(target, { throwIfNoEntry: false });
  if (expected.kind === "missing") {
    if (st) throw new Error("File appeared after preview");
    return;
  }
  if (!st) throw new Error("File disappeared after preview");
  if (!st.isFile() || st.nlink !== 1 || st.size > maxBytes) throw new Error("Unsafe restore target");
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const file = fs.fstatSync(fd);
    if (
      !file.isFile() ||
      file.ino !== st.ino ||
      file.dev !== st.dev ||
      file.size !== expected.size ||
      (file.mode & 0o777) !== expected.permissions
    )
      throw new Error("File changed after preview");
    const bytes = Buffer.allocUnsafe(file.size + 1);
    const size = fs.readSync(fd, bytes, 0, bytes.length, null);
    if (size !== file.size || createHash("sha256").update(bytes.subarray(0, size)).digest("hex") !== expected.sha256) {
      throw new Error("File changed after preview");
    }
  } finally {
    fs.closeSync(fd);
  }
}

export async function writeCheckpointFile(
  root: string,
  item: RestorePreviewFile,
  bytes: Buffer | null,
  maxBytes: number,
  authorize: () => void,
  refresh: (temporaryPath: string) => Promise<void>,
) {
  if (process.platform !== "linux") throw new Error("Directory-bound restore is unavailable on this platform");
  const flags = fs.constants.O_DIRECTORY | fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW;
  const fds: number[] = [];
  const bind = (dir: string) => {
    const fd = fs.openSync(dir, flags);
    fds.push(fd);
    return `/proc/self/fd/${fd}`;
  };
  try {
    let parent = bind("/");
    for (const part of root.split("/").filter(Boolean)) parent = bind(path.join(parent, part));
    let canonical = root;
    function validateParent() {
      authorize();
      if (fs.realpathSync.native(parent) !== canonical) throw new Error("Checkout directory changed");
      if (canonical !== root && fs.lstatSync(path.join(parent, ".git"), { throwIfNoEntry: false }))
        throw new Error("Nested repository");
    }
    for (const part of item.path.split("/").slice(0, -1)) {
      const child = path.join(parent, part);
      if (item.effect === "recreate" && !fs.lstatSync(child, { throwIfNoEntry: false })) {
        validateParent();
        fs.mkdirSync(child, { mode: 0o755 });
      }
      parent = bind(child);
      canonical = path.join(canonical, part);
      validateParent();
    }
    const target = path.join(parent, path.basename(item.path));
    function validateTarget() {
      validateParent();
      verifyTarget(target, item.expectedCurrent!, maxBytes);
    }
    validateTarget();
    if (bytes === null) {
      await fs.promises.unlink(target);
      return;
    }
    const temp = path.join(parent, `.sgy-restore-${randomUUID()}.tmp`);
    const handle = await fs.promises.open(
      temp,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
      0o600,
    );
    let renamed = false;
    try {
      validateParent();
      await handle.writeFile(bytes);
      validateParent();
      await handle.chmod(item.preEntry!.permissions);
      await refresh(path.posix.join(path.posix.dirname(item.path), path.basename(temp)));
      validateTarget();
      const original = fs.fstatSync(handle.fd);
      const live = fs.lstatSync(temp);
      if (original.ino !== live.ino || original.dev !== live.dev || live.nlink !== 1)
        throw new Error("Restore temporary file changed");
      if (item.effect === "recreate") {
        await fs.promises.link(temp, target);
      } else {
        await fs.promises.rename(temp, target);
        renamed = true;
      }
    } finally {
      await handle.close();
      if (!renamed) await fs.promises.rm(temp, { force: true });
    }
  } finally {
    for (const fd of fds.reverse()) fs.closeSync(fd);
  }
}
