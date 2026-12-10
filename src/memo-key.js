// Per-install key for the persisted redaction memo. Persisted entries are
// addressed by an HMAC under this key, so a reader of the storage alone
// cannot confirm a guessed input. The key lives beside the opencode data
// directory, never in the config directory (dotfiles are often versioned),
// and is never logged.

import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { errorFields } from "./logger.js";

const KEY_BYTES = 32;
const KEY_FILE_MODE = 0o600;
const KEY_DIR_MODE = 0o700;
const GROUP_OTHER_BITS = 0o077;
const KEY_ID_CHARS = 16;
export const KEY_FILE_ENV = "OPENCODE_REDACT_KEY_FILE";

/** `OPENCODE_REDACT_KEY_FILE`, else `<XDG data home>/opencode/opencode-redact/memo.key`. */
export function resolveKeyPath(env = process.env, home = homedir()) {
  if (env[KEY_FILE_ENV]) return env[KEY_FILE_ENV];
  const dataHome = env.XDG_DATA_HOME || join(home, ".local", "share");
  return join(dataHome, "opencode", "opencode-redact", "memo.key");
}

/**
 * Reads an existing key file, or returns `null` for one that is not safe to
 * use: not a regular file, not exactly the key size, owned by another user or
 * accessible to group or others. A file that may already have been read by
 * someone else is rejected, never repaired. The file is opened without
 * following a symbolic link (and without blocking on a pipe) and every check is made on the open descriptor, so
 * the file cannot be swapped between the checks and the read. `uid` is
 * `undefined` where the platform has no user ids; modes carry no meaning on
 * Windows either.
 */
function readKey(path, uid) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size !== KEY_BYTES) return null;
    if (process.platform !== "win32" && (info.mode & GROUP_OTHER_BITS) !== 0) return null;
    if (uid !== undefined && info.uid !== uid) return null;
    const key = Buffer.alloc(KEY_BYTES);
    return readSync(fd, key, 0, KEY_BYTES, 0) === KEY_BYTES ? key : null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Creates the key file complete and owner-only in one step: the key is written
 * to a private temporary file and hard-linked into place, so no reader ever
 * sees a partial file. Returns the new key, or `null` when the file exists.
 */
function createKey(path) {
  const key = randomBytes(KEY_BYTES);
  const temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const fd = openSync(temporary, "wx", KEY_FILE_MODE);
  try {
    try {
      writeSync(fd, key);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temporary, path);
    return key;
  } catch (err) {
    if (err?.code === "EEXIST") return null;
    throw err;
  } finally {
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary name is only a second link to the key; a leftover is harmless.
    }
  }
}

/**
 * Reads the key file, creating it when absent (a concurrent instance's file
 * wins and is read instead). Returns `{ key, id }`, or `null` when the key
 * cannot be created, read or trusted, which disables persistence.
 */
export function loadMemoKey({ path = resolveKeyPath(), uid = process.getuid?.(), log = () => {} } = {}) {
  try {
    if (!isAbsolute(path)) {
      log("warn", "redaction memo key path must be absolute; persistence disabled");
      return null;
    }
    mkdirSync(dirname(path), { recursive: true, mode: KEY_DIR_MODE });
    const key = createKey(path) ?? readKey(path, uid);
    if (!key) {
      log("warn", "redaction memo key file is unsafe or invalid; persistence disabled");
      return null;
    }
    return { key, id: createHash("sha256").update(key).digest("hex").slice(0, KEY_ID_CHARS) };
  } catch (err) {
    log("warn", "redaction memo key unavailable; persistence disabled", errorFields(err));
    return null;
  }
}
