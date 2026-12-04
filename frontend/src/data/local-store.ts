import { SEED_ROWS } from './seed'
import type { EntryRow } from './types'

// 本地持久化：数据放在 localStorage 里，刷新、关掉再打开都还在。
// v2 信封：除业务条目外，还保存操作流水、照片证据关联与单调序列号，
// 让多个标签页基于同一份最新数据做行级合并，旧标签不能再整表覆盖新结果。
export const STORAGE_KEY = 'field-sampler:entries'
export const STORAGE_VERSION = 2

/** 一条不可变的操作留痕：确认、撤回以及被规则拦下的动作都会记录。 */
export type OperationRecord = {
  seq: number
  time: string
  tab: string
  module: string
  rowId: number
  businessKey: string
  action: string
  fromStatus: string
  toStatus: string
  result: 'success' | 'rejected'
  note: string
}

/** 照片确认后形成的证据关联（按「照片编号 + 样品编号」去重）。 */
export type PhotoEvidence = {
  photoId: number
  photoCode: string
  specimenId: number | null
  specimenCode: string
  status: '已核销' | '留档待复核' | '待匹配样品' | '照片已撤回'
  photoAction: string
  tab: string
  confirmedAt: string
  updatedAt: string
}

export type StoreEnvelope = {
  version: number
  entries: Record<string, EntryRow[]>
  operationLog: OperationRecord[]
  photoEvidence: PhotoEvidence[]
  seq: number
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function seedEnvelope(): StoreEnvelope {
  return {
    version: STORAGE_VERSION,
    entries: clone(SEED_ROWS),
    operationLog: [],
    photoEvidence: [],
    seq: 0,
  }
}

function hasEnvelopeShape(raw: unknown): raw is StoreEnvelope {
  return (
    typeof raw === 'object' &&
    raw !== null &&
    'entries' in raw &&
    'operationLog' in raw &&
    'photoEvidence' in raw &&
    'seq' in raw
  )
}

/** 兼容旧版本：旧数据只有业务条目，迁移进 v2 信封并保留原内容。 */
function migrate(parsed: unknown): StoreEnvelope {
  if (hasEnvelopeShape(parsed)) {
    const envelope = parsed as StoreEnvelope
    return {
      version: STORAGE_VERSION,
      entries: { ...clone(SEED_ROWS), ...clone(envelope.entries) },
      operationLog: Array.isArray(envelope.operationLog) ? envelope.operationLog : [],
      photoEvidence: Array.isArray(envelope.photoEvidence) ? envelope.photoEvidence : [],
      seq: typeof envelope.seq === 'number' ? envelope.seq : 0,
    }
  }
  // 旧版直接把 Record<string, EntryRow[]> 存在同一个键上。
  const legacy = (parsed ?? {}) as Record<string, EntryRow[]>
  return { ...seedEnvelope(), entries: { ...clone(SEED_ROWS), ...clone(legacy) } }
}

/** 是否处于带 localStorage 的浏览器环境（Node 等非浏览器环境也可能挂着 window）。 */
function hasLocalStorage(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.localStorage !== 'undefined' &&
    window.localStorage !== null
  )
}

function readFromStorage(): StoreEnvelope {
  // 任何一次存储访问（含只写不读的标签）都先挂上跨标签监听，
  // 保证该标签之后不会因为没读过数据而漏掉其它标签的缓存失效通知。
  bindStorageListener()
  if (!hasLocalStorage()) {
    return seedEnvelope()
  }
  const raw = window.localStorage.getItem(STORAGE_KEY)
  if (!raw) {
    const seeded = seedEnvelope()
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded))
    return seeded
  }
  try {
    return migrate(JSON.parse(raw))
  } catch {
    const seeded = seedEnvelope()
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded))
    return seeded
  }
}

let cache: StoreEnvelope | null = null
let storageListenerBound = false

/** 别的标签页写入后，本标签的缓存立即作废，下一次读取拿到最新数据。 */
function bindStorageListener(): void {
  if (storageListenerBound || typeof window === 'undefined' || !window.addEventListener) {
    return
  }
  window.addEventListener('storage', (event) => {
    if (event.key === STORAGE_KEY) {
      cache = null
    }
  })
  storageListenerBound = true
}
function envelope(): StoreEnvelope {
  // readFromStorage 内部已保证 storage 监听被绑定，这里只需按需加载缓存。
  if (cache === null) {
    cache = readFromStorage()
  }
  return cache
}

export function allRows(): Record<string, EntryRow[]> {
  return envelope().entries
}

/** 完整信封（含操作流水与证据集合），只读场景使用。 */
export function readEnvelope(): StoreEnvelope {
  return envelope()
}

export function listRows(key: string): EntryRow[] {
  return allRows()[key] ?? []
}

export function listOperationLog(module?: string): OperationRecord[] {
  const log = envelope().operationLog
  return typeof module === 'string' ? log.filter((item) => item.module === module) : log
}

export function listPhotoEvidence(): PhotoEvidence[] {
  return clone(envelope().photoEvidence)
}

/**
 * 事务式写入：每次都从 localStorage 重新读取最新信封，
 * 由 updater 在最新数据上做行级合并，再一次性落盘。
 * 旧标签即便开页时缓存过旧数据，提交时也只改自己那条记录，
 * 不会把其它标签已经成功的确认/撤回填掉。
 */
export function mutate<T>(updater: (envelope: StoreEnvelope) => T): T {
  const fresh = readFromStorage()
  const result = updater(fresh)
  fresh.version = STORAGE_VERSION
  cache = fresh
  if (hasLocalStorage()) {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(fresh))
  }
  return result
}

/** 仅重置单个模块：条目回到示例，同时清掉与该模块相关的留痕。 */
export function resetRows(key: string): EntryRow[] {
  return mutate((envelope) => {
    const rows = clone(SEED_ROWS[key] ?? [])
    envelope.entries[key] = rows
    envelope.operationLog = envelope.operationLog.filter((item) => item.module !== key)
    if (key === 'photo') {
      envelope.photoEvidence = []
    }
    if (key === 'specimen') {
      envelope.photoEvidence = envelope.photoEvidence.map((item) => ({
        ...item,
        specimenId: null,
        specimenCode: '',
        status: item.status === '已核销' ? '留档待复核' : item.status,
      }))
    }
    return rows
  })
}

export function storageKey(): string {
  return STORAGE_KEY
}
