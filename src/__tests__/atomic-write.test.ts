import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  writeFileAtomic,
  writeFileAtomicSync,
  writeJsonAtomic,
  writeJsonAtomicSync,
  type AtomicWriteJsonOptions,
  type AtomicWriteOptions,
} from '../atomic-write'

/** Unified view over the sync and async variants; sync throws become rejections. */
interface Variant {
  name: string
  write: (
    file: string,
    data: string | Uint8Array,
    options?: AtomicWriteOptions
  ) => Promise<void>
  writeJson: (
    file: string,
    value: unknown,
    options?: AtomicWriteJsonOptions
  ) => Promise<void>
  /** Make the rename step fail. */
  failRename: (error: Error) => void
  /** Make the data write step fail. */
  failWrite: (error: Error) => void
  /** Make the temporary file removal fail; returns the spy on the removal. */
  failRemove: (error: Error) => jest.SpyInstance
  /** Make the lookup of the existing target fail. */
  failStat: (error: Error) => void
  /** Make the second fsync (the parent directory) fail. */
  failDirectoryFsync: (error: Error) => Promise<void>
  /** Spy on the fsync step. */
  spyFsync: () => Promise<jest.SpyInstance>
}

async function fileHandlePrototype(): Promise<Record<string, unknown>> {
  const probe = path.join(os.tmpdir(), `atomic-write-probe-${process.pid}`)
  const handle = await fs.promises.open(probe, 'w')
  try {
    return Object.getPrototypeOf(handle) as Record<string, unknown>
  } finally {
    await handle.close()
    fs.rmSync(probe, { force: true })
  }
}

const variants: Variant[] = [
  {
    name: 'sync',
    // eslint-disable-next-line @typescript-eslint/require-await -- sync throws must surface as rejections
    write: async (file, data, options) => {
      writeFileAtomicSync(file, data, options)
    },
    // eslint-disable-next-line @typescript-eslint/require-await -- sync throws must surface as rejections
    writeJson: async (file, value, options) => {
      writeJsonAtomicSync(file, value, options)
    },
    failRename: (error) => {
      jest.spyOn(fs, 'renameSync').mockImplementation(() => {
        throw error
      })
    },
    failWrite: (error) => {
      jest.spyOn(fs, 'writeFileSync').mockImplementation(() => {
        throw error
      })
    },
    failRemove: (error) =>
      jest.spyOn(fs, 'rmSync').mockImplementation(() => {
        throw error
      }),
    failStat: (error) => {
      jest.spyOn(fs, 'statSync').mockImplementation(() => {
        throw error
      })
    },
    failDirectoryFsync: (error) => {
      let calls = 0
      jest.spyOn(fs, 'fsyncSync').mockImplementation(() => {
        calls += 1
        if (calls === 2) throw error
      })
      return Promise.resolve()
    },
    spyFsync: () => Promise.resolve(jest.spyOn(fs, 'fsyncSync')),
  },
  {
    name: 'async',
    write: (file, data, options) => writeFileAtomic(file, data, options),
    writeJson: (file, value, options) => writeJsonAtomic(file, value, options),
    failRename: (error) => {
      jest.spyOn(fs.promises, 'rename').mockRejectedValue(error)
    },
    failWrite: (error) => {
      const original = fs.promises.open.bind(fs.promises)
      jest.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
        const handle = await original(...args)
        jest.spyOn(handle, 'writeFile').mockRejectedValue(error)
        return handle
      })
    },
    failRemove: (error) =>
      jest.spyOn(fs.promises, 'rm').mockRejectedValue(error),
    failStat: (error) => {
      jest.spyOn(fs.promises, 'stat').mockRejectedValue(error)
    },
    failDirectoryFsync: async (error) => {
      let calls = 0
      jest
        .spyOn(await fileHandlePrototype(), 'sync' as never)
        .mockImplementation((() => {
          calls += 1
          return calls === 2 ? Promise.reject(error) : Promise.resolve()
        }) as never)
    },
    spyFsync: async () =>
      jest.spyOn(await fileHandlePrototype(), 'sync' as never) as never,
  },
]

describe('atomic write', () => {
  let directory: string

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-'))
  })

  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  describe.each(variants)('$name', (variant) => {
    it('creates a new file from a string and from a Uint8Array', async () => {
      const textFile = path.join(directory, 'text.txt')
      const binaryFile = path.join(directory, 'binary.bin')
      const bytes = new Uint8Array([0, 1, 2, 253, 254, 255])

      await variant.write(textFile, 'héllo')
      await variant.write(binaryFile, bytes)

      expect(fs.readFileSync(textFile, 'utf8')).toBe('héllo')
      expect([...fs.readFileSync(binaryFile)]).toEqual([...bytes])
    })

    it('replaces an existing file and leaves no temporary file', async () => {
      const file = path.join(directory, 'data.txt')
      fs.writeFileSync(file, 'old')

      await variant.write(file, 'new')

      expect(fs.readFileSync(file, 'utf8')).toBe('new')
      expect(fs.readdirSync(directory)).toEqual(['data.txt'])
    })

    it('creates missing parent directories only with mkdir', async () => {
      const nested = path.join(directory, 'a', 'b', 'data.txt')

      await expect(variant.write(nested, 'x')).rejects.toMatchObject({
        code: 'ENOENT',
      })
      await variant.write(nested, 'x', { mkdir: true })

      expect(fs.readFileSync(nested, 'utf8')).toBe('x')
    })

    it('surfaces a failure to look up the existing target', async () => {
      const file = path.join(directory, 'data.txt')
      fs.writeFileSync(file, 'old')
      const error = Object.assign(new Error('denied'), { code: 'EACCES' })
      variant.failStat(error)

      await expect(variant.write(file, 'new')).rejects.toBe(error)

      jest.restoreAllMocks()
      expect(fs.readFileSync(file, 'utf8')).toBe('old')
      expect(fs.readdirSync(directory)).toEqual(['data.txt'])
    })

    it('does not keep setuid, setgid or sticky bits of the existing file', async () => {
      const file = path.join(directory, 'data.txt')
      fs.writeFileSync(file, 'old')
      fs.chmodSync(file, 0o4755)

      await variant.write(file, 'new')

      expect(fs.statSync(file).mode & 0o7777).toBe(0o755)
    })

    it('keeps the existing mode by default and lets an explicit mode override it', async () => {
      const file = path.join(directory, 'data.txt')
      fs.writeFileSync(file, 'old')
      fs.chmodSync(file, 0o640)
      const previousUmask = process.umask(0o077)
      try {
        await variant.write(file, 'one')
        expect(fs.statSync(file).mode & 0o7777).toBe(0o640)

        await variant.write(file, 'two', { mode: 0o664 })
        expect(fs.statSync(file).mode & 0o7777).toBe(0o664)
      } finally {
        process.umask(previousUmask)
      }
    })

    it('applies an explicit mode to a new file regardless of umask', async () => {
      const file = path.join(directory, 'new.txt')
      const previousUmask = process.umask(0o077)
      try {
        await variant.write(file, 'x', { mode: 0o644 })
      } finally {
        process.umask(previousUmask)
      }

      expect(fs.statSync(file).mode & 0o7777).toBe(0o644)
    })

    it('fsyncs the file and its parent directory only when requested', async () => {
      const file = path.join(directory, 'data.txt')
      const spy = await variant.spyFsync()

      await variant.write(file, 'x')
      expect(spy).not.toHaveBeenCalled()

      await variant.write(file, 'y', { fsync: true })
      expect(spy).toHaveBeenCalledTimes(2)
    })

    it.each(['EISDIR', 'EPERM', 'EINVAL', 'ENOTSUP'])(
      'ignores a directory fsync that fails with %s',
      async (code) => {
        const file = path.join(directory, 'data.txt')
        await variant.failDirectoryFsync(
          Object.assign(new Error('unsupported'), { code })
        )

        await variant.write(file, 'x', { fsync: true })

        expect(fs.readFileSync(file, 'utf8')).toBe('x')
      }
    )

    it('treats a path below a regular file as absent and fails to create it', async () => {
      const blocker = path.join(directory, 'blocker')
      fs.writeFileSync(blocker, 'x')

      await expect(
        variant.write(path.join(blocker, 'child.txt'), 'y')
      ).rejects.toMatchObject({ code: 'ENOTDIR' })
    })

    it('surfaces another directory fsync failure although the new content is in place', async () => {
      const file = path.join(directory, 'data.txt')
      const error = Object.assign(new Error('io'), { code: 'EIO' })
      await variant.failDirectoryFsync(error)

      await expect(variant.write(file, 'x', { fsync: true })).rejects.toBe(
        error
      )

      jest.restoreAllMocks()
      expect(fs.readFileSync(file, 'utf8')).toBe('x')
    })

    it('rethrows a rename failure, keeps the target and removes the temporary file', async () => {
      const file = path.join(directory, 'data.txt')
      fs.writeFileSync(file, 'old')
      const error = new Error('rename failed')
      variant.failRename(error)

      await expect(variant.write(file, 'new')).rejects.toBe(error)

      jest.restoreAllMocks()
      expect(fs.readFileSync(file, 'utf8')).toBe('old')
      expect(fs.readdirSync(directory)).toEqual(['data.txt'])
    })

    it('rethrows a write failure, keeps the target and removes the temporary file', async () => {
      const file = path.join(directory, 'data.txt')
      fs.writeFileSync(file, 'old')
      const error = new Error('write failed')
      variant.failWrite(error)

      await expect(variant.write(file, 'new')).rejects.toBe(error)

      jest.restoreAllMocks()
      expect(fs.readFileSync(file, 'utf8')).toBe('old')
      expect(fs.readdirSync(directory)).toEqual(['data.txt'])
    })

    it('does not let a cleanup failure mask the original error', async () => {
      const file = path.join(directory, 'data.txt')
      const error = new Error('rename failed')
      variant.failRename(error)
      const removal = variant.failRemove(new Error('remove failed'))

      await expect(variant.write(file, 'new')).rejects.toBe(error)

      expect(removal).toHaveBeenCalledTimes(1)
    })

    describe('JSON', () => {
      it('forwards mode and mkdir to the file writer', async () => {
        const file = path.join(directory, 'nested', 'data.json')

        await variant.writeJson(file, { a: 1 }, { mkdir: true, mode: 0o600 })

        expect(fs.readFileSync(file, 'utf8')).toBe('{"a":1}')
        expect(fs.statSync(file).mode & 0o7777).toBe(0o600)
      })

      it('forwards fsync to the file writer', async () => {
        const file = path.join(directory, 'data.json')
        const spy = await variant.spyFsync()

        await variant.writeJson(file, { a: 1 }, { fsync: true })

        expect(spy).toHaveBeenCalledTimes(2)
      })

      it('writes compact JSON by default', async () => {
        const file = path.join(directory, 'data.json')
        const value = { a: 1, b: ['x'] }

        await variant.writeJson(file, value)

        expect(fs.readFileSync(file, 'utf8')).toBe(JSON.stringify(value))
      })

      it('honors indent and trailingNewline', async () => {
        const file = path.join(directory, 'data.json')
        const value = { a: 1, b: ['x'] }

        await variant.writeJson(file, value, {
          indent: 2,
          trailingNewline: true,
        })

        expect(fs.readFileSync(file, 'utf8')).toBe(
          JSON.stringify(value, undefined, 2) + '\n'
        )
      })

      it('rejects a non-serializable value without touching the file', async () => {
        const file = path.join(directory, 'data.json')

        await expect(variant.writeJson(file, undefined)).rejects.toBeInstanceOf(
          TypeError
        )

        expect(fs.readdirSync(directory)).toEqual([])
      })

      it('propagates JSON.stringify errors and keeps the target', async () => {
        const file = path.join(directory, 'data.json')
        fs.writeFileSync(file, '{"keep":true}')
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic

        await expect(variant.writeJson(file, cyclic)).rejects.toThrow(
          /circular/i
        )

        expect(fs.readFileSync(file, 'utf8')).toBe('{"keep":true}')
        expect(fs.readdirSync(directory)).toEqual(['data.json'])
      })
    })
  })

  it('async variants never throw synchronously', () => {
    const file = path.join(directory, 'data.json')

    const promise = writeJsonAtomic(file, undefined)

    expect(promise).toBeInstanceOf(Promise)
    return expect(promise).rejects.toBeInstanceOf(TypeError)
  })

  it('uses distinct temporary names for concurrent async writes to one path', async () => {
    const file = path.join(directory, 'data.txt')
    const original = fs.promises.open.bind(fs.promises)
    const temporaryNames: string[] = []
    jest.spyOn(fs.promises, 'open').mockImplementation((...args) => {
      temporaryNames.push(String(args[0]))
      return original(...args)
    })

    await Promise.all([
      writeFileAtomic(file, 'first'),
      writeFileAtomic(file, 'second'),
    ])

    expect(temporaryNames).toHaveLength(2)
    expect(new Set(temporaryNames).size).toBe(2)
    expect(['first', 'second']).toContain(fs.readFileSync(file, 'utf8'))
    expect(fs.readdirSync(directory)).toEqual(['data.txt'])
  })
})
