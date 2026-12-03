import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Options for {@link writeFileAtomic} and {@link writeFileAtomicSync}. */
export interface AtomicWriteOptions {
  /**
   * Permission bits of the written file, applied regardless of umask.
   * Default: the existing target's mode, or the umask default for a new file.
   */
  mode?: number
  /**
   * Flush the temporary file to disk before the rename, and the parent
   * directory afterwards so the rename itself survives a crash. Default: false.
   * Platforms that cannot fsync a directory skip that step. If it fails
   * otherwise, the error is thrown although the new content is already in place.
   */
  fsync?: boolean
  /**
   * Create the parent directory (recursively) first; for a symlink, the parent
   * of the file it points at. Default: false.
   */
  mkdir?: boolean
}

/** Options for {@link writeJsonAtomic} and {@link writeJsonAtomicSync}. */
export interface AtomicWriteJsonOptions extends AtomicWriteOptions {
  /** Passed to `JSON.stringify` as `space`. Default: compact output. */
  indent?: number | string
  /** Append a newline after the JSON text. Default: false. */
  trailingNewline?: boolean
}

function temporaryPathFor(target: string): string {
  return path.join(
    path.dirname(target),
    `.${path.basename(target)}.${process.pid}.${randomUUID()}.tmp`
  )
}

function modeOf(stats: fs.Stats | undefined): number | undefined {
  return stats === undefined ? undefined : stats.mode & 0o777
}

function isAbsent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

async function statIfExists(target: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(target)
  } catch (error) {
    if (isAbsent(error)) return undefined
    throw error
  }
}

/** The kernel allows 40 symlink traversals in one lookup. */
const MAX_SYMLINK_DEPTH = 40

function tooManyLinks(target: string): Error {
  return Object.assign(
    new Error(`Too many levels of symbolic links: ${target}`),
    { code: 'ELOOP' }
  )
}

/**
 * Follows symlinks on the final path component, dangling ones included, so the
 * file the link points at is replaced instead of the link. The link's
 * directory is made real first: the OS resolves a relative link target against
 * that real directory, which differs from a lexical join when the directory is
 * itself a symlink.
 */
function resolveSymlinkSync(target: string): string {
  let current = target
  for (let depth = 0; depth <= MAX_SYMLINK_DEPTH; depth++) {
    let directory: string
    try {
      directory = fs.realpathSync(path.dirname(current))
    } catch (error) {
      if (isAbsent(error)) return current
      throw error
    }
    current = path.join(directory, path.basename(current))
    if (!fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return current
    }
    current = path.resolve(directory, fs.readlinkSync(current))
  }
  throw tooManyLinks(target)
}

async function resolveSymlink(target: string): Promise<string> {
  let current = target
  for (let depth = 0; depth <= MAX_SYMLINK_DEPTH; depth++) {
    let directory: string
    let stats: fs.Stats
    try {
      directory = await fs.promises.realpath(path.dirname(current))
      current = path.join(directory, path.basename(current))
      stats = await fs.promises.lstat(current)
    } catch (error) {
      if (isAbsent(error)) return current
      throw error
    }
    if (!stats.isSymbolicLink()) return current
    current = path.resolve(directory, await fs.promises.readlink(current))
  }
  throw tooManyLinks(target)
}

/** Cleanup runs while another error is propagating and must not replace it. */
function ignoreErrors(cleanup: () => void): void {
  try {
    cleanup()
  } catch {
    // The original error is the one worth reporting.
  }
}

async function ignoreErrorsAsync(cleanup: () => Promise<void>): Promise<void> {
  try {
    await cleanup()
  } catch {
    // The original error is the one worth reporting.
  }
}

/** Whether the error means this platform cannot fsync a directory. */
function isDirectoryFsyncUnsupported(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return (
    code === 'EISDIR' ||
    code === 'EPERM' ||
    code === 'EINVAL' ||
    code === 'ENOTSUP'
  )
}

function fsyncDirectorySync(directory: string): void {
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(directory, 'r')
    fs.fsyncSync(descriptor)
  } catch (error) {
    if (!isDirectoryFsyncUnsupported(error)) throw error
  } finally {
    if (descriptor !== undefined) {
      const opened = descriptor
      ignoreErrors(() => {
        fs.closeSync(opened)
      })
    }
  }
}

async function fsyncDirectory(directory: string): Promise<void> {
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(directory, 'r')
    await handle.sync()
  } catch (error) {
    if (!isDirectoryFsyncUnsupported(error)) throw error
  } finally {
    if (handle !== undefined) {
      const opened = handle
      await ignoreErrorsAsync(() => opened.close())
    }
  }
}

function serializeJson(value: unknown, options: AtomicWriteJsonOptions) {
  const text = JSON.stringify(value, undefined, options.indent) as
    string | undefined
  if (text === undefined) {
    throw new TypeError(`Cannot serialize a ${typeof value} value as JSON`)
  }
  return options.trailingNewline ? `${text}\n` : text
}

/**
 * Replaces the content of `filePath` so that readers see either the previous
 * content or the complete new content, never a partial write.
 *
 * The data is written to a uniquely named temporary file in the same
 * directory and renamed over the target. On failure the temporary file is
 * removed and the original error is thrown, leaving the target unchanged.
 * If `filePath` is a symlink (or a chain of them, dangling ones included),
 * the file it points at is replaced and the link is left intact.
 * The result is a new file: of an existing file, only the rwx permission bits
 * are kept (not setuid, setgid or sticky); its owner, group, ACLs and extended
 * attributes are not.
 */
export function writeFileAtomicSync(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): void {
  const target = resolveSymlinkSync(path.resolve(filePath))
  if (options.mkdir) {
    fs.mkdirSync(path.dirname(target), { recursive: true })
  }
  const mode =
    options.mode ?? modeOf(fs.statSync(target, { throwIfNoEntry: false }))
  const temporary = temporaryPathFor(target)
  let descriptor: number | undefined
  try {
    descriptor = fs.openSync(temporary, 'wx', mode)
    if (mode !== undefined) {
      fs.fchmodSync(descriptor, mode)
    }
    fs.writeFileSync(descriptor, data)
    if (options.fsync) {
      fs.fsyncSync(descriptor)
    }
    const opened = descriptor
    descriptor = undefined
    fs.closeSync(opened)
    fs.renameSync(temporary, target)
  } catch (error) {
    if (descriptor !== undefined) {
      const opened = descriptor
      ignoreErrors(() => {
        fs.closeSync(opened)
      })
    }
    ignoreErrors(() => {
      fs.rmSync(temporary, { force: true })
    })
    throw error
  }
  if (options.fsync) {
    fsyncDirectorySync(path.dirname(target))
  }
}

/**
 * Async variant of {@link writeFileAtomicSync} with identical semantics;
 * failures reject the returned promise.
 */
export async function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  options: AtomicWriteOptions = {}
): Promise<void> {
  const target = await resolveSymlink(path.resolve(filePath))
  if (options.mkdir) {
    await fs.promises.mkdir(path.dirname(target), { recursive: true })
  }
  const mode = options.mode ?? modeOf(await statIfExists(target))
  const temporary = temporaryPathFor(target)
  let handle: fs.promises.FileHandle | undefined
  try {
    handle = await fs.promises.open(temporary, 'wx', mode)
    if (mode !== undefined) {
      await handle.chmod(mode)
    }
    await handle.writeFile(data)
    if (options.fsync) {
      await handle.sync()
    }
    const opened = handle
    handle = undefined
    await opened.close()
    await fs.promises.rename(temporary, target)
  } catch (error) {
    if (handle !== undefined) {
      const opened = handle
      await ignoreErrorsAsync(() => opened.close())
    }
    await ignoreErrorsAsync(() => fs.promises.rm(temporary, { force: true }))
    throw error
  }
  if (options.fsync) {
    await fsyncDirectory(path.dirname(target))
  }
}

/**
 * Serializes `value` with `JSON.stringify` and writes it with
 * {@link writeFileAtomicSync}.
 * @throws {TypeError} If the value has no JSON representation (for example
 * `undefined`); the filesystem is not touched.
 */
export function writeJsonAtomicSync(
  filePath: string,
  value: unknown,
  options: AtomicWriteJsonOptions = {}
): void {
  writeFileAtomicSync(filePath, serializeJson(value, options), options)
}

/**
 * Async variant of {@link writeJsonAtomicSync}; failures, including the
 * `TypeError`, reject the returned promise.
 */
export async function writeJsonAtomic(
  filePath: string,
  value: unknown,
  options: AtomicWriteJsonOptions = {}
): Promise<void> {
  await writeFileAtomic(filePath, serializeJson(value, options), options)
}
