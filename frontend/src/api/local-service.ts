import { MODULE_BY_KEY } from '@/data/modules'
import {
  allRows,
  listOperationLog,
  listPhotoEvidence,
  listRows,
  mutate,
  readEnvelope,
  resetRows,
} from '@/data/local-store'
import type { StoreEnvelope } from '@/data/local-store'
import type {
  ActionResult,
  EntryRow,
  ModuleMeta,
  OverviewResult,
  PageResult,
} from '@/data/types'
import type { OperationRecord, PhotoEvidence } from '@/data/local-store'
import { domainFor } from '@/domain'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']
const CONFIRMED = '已确认'
const WITHDRAWN = '已撤回'
const REVIEW_HOLD = '留档待复核'

// 现场拍照与样品登记的业务键字段，证据关联只认样品编号，不依赖内部 id。
const SPECIMEN_MODULE = 'specimen'
const PHOTO_MODULE = 'photo'
const SPECIMEN_CODE_FIELD = '样品编号'
const PHOTO_CODE_FIELD = '照片编号'

// 写在样品条目上的派生字段（仅展示，不参与登记/导出）。
const SPECIMEN_PENDING_FIELD = '照片证据待办'
const SPECIMEN_LINKS_FIELD = '关联照片证据'
// 写在照片条目上的派生字段。
const PHOTO_SPECIMEN_FIELD = '关联样品编号'
const PHOTO_EVIDENCE_FIELD = '证据状态'

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const rows = key === SPECIMEN_MODULE || key === PHOTO_MODULE ? withDerivedColumns(key) : listRows(key)
  const matched = filterRows(rows, filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const entry = mutate((envelope) => {
    const rows = envelope.entries[key] ?? []
    // 始终在最新数据上取号，避免两个标签同时登记时撞 id、互相覆盖。
    const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
    const created: EntryRow = {
      id,
      ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
      status: meta.statuses[0],
      pending: true,
      abnormal: false,
    }
    envelope.entries[key] = [...rows, created]
    return created
  })
  return { ok: true, message: `${meta.entity}已登记` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const result = mutate((envelope) => {
    const rows = envelope.entries[key] ?? []
    const index = rows.findIndex((row) => Number(row.id) === id)
    if (index < 0) {
      return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` } as ActionResult
    }
    const current = rows[index]
    const businessKey = String(meta.fields[0] ? current[meta.fields[0]] ?? '' : id)

    // 模块配置的联动拦截规则（在最新数据上判断，旧标签看到的旧状态不能放行）。
    const hold = meta.hold
    if (hold && action === hold.action) {
      const link = current[hold.match_field]
      if (
        !link ||
        (envelope.entries[hold.source] ?? []).some(
          (row) => row[hold.match_field] === link && row.status === hold.source_status,
        )
      ) {
        recordOperation(envelope, {
          module: key,
          rowId: id,
          businessKey,
          action,
          fromStatus: String(current.status),
          toStatus: String(current.status),
          result: 'rejected',
          note: hold.message,
        })
        return { ok: false, message: hold.message }
      }
    }

    const lastStatus = meta.statuses[meta.statuses.length - 1]
    const isNegative = NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb))
    const updated: EntryRow = {
      ...current,
      status: target,
      pending: target !== lastStatus && target !== CONFIRMED,
      abnormal: isNegative,
    }
    const nextRows = [...rows]
    nextRows[index] = updated
    envelope.entries[key] = nextRows

    let note = `状态由「${current.status}」流转为「${target}」`
    if (key === PHOTO_MODULE) {
      note = applyPhotoSideEffect(envelope, updated, action)
    } else if (key === SPECIMEN_MODULE) {
      note = applySpecimenSideEffect(envelope, updated, action)
    }

    recordOperation(envelope, {
      module: key,
      rowId: id,
      businessKey,
      action,
      fromStatus: String(current.status),
      toStatus: target,
      result: 'success',
      note,
    })
    return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」${note ? `；${note}` : ''}` }
  })
  return result
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

// ===== 照片证据与样品待办的联动规则 =====

/**
 * 照片确认：按照片字段中出现的样品编号兼容关联已有样品。
 * - 样品真实处于「已确认」：证据核销，回写样品证据待办；
 * - 样品已撤回或未确认：只封作留档证据等复核，绝不代行样品确认；
 * - 找不到样品编号：挂在原照片待验申请下，留待人工匹配。
 * 同一确认结果重投（含重开页面重复提交）只更新同一条证据，不重复登记关联。
 */
function applyPhotoSideEffect(envelope: StoreEnvelope, photo: EntryRow, action: string): string {
  const photoCode = String(photo[PHOTO_CODE_FIELD] ?? '')
  const now = new Date().toISOString()
  const specimenCode = findSpecimenCode(photo)
  const specimens = envelope.entries[SPECIMEN_MODULE] ?? []
  const specimen = specimenCode
    ? specimens.find((row) => String(row[SPECIMEN_CODE_FIELD] ?? '') === specimenCode)
    : undefined

  if (action.startsWith('撤回')) {
    const existing = envelope.photoEvidence.find((item) => item.photoId === photo.id)
    if (existing) {
      existing.status = '照片已撤回'
      existing.photoAction = action
      existing.updatedAt = now
    }
    refreshSpecimenDerived(envelope)
    return existing
      ? `照片已撤回，原证据「${existing.photoCode}」保留留痕，不再核销任何样品确认`
      : '照片已撤回，未形成过证据关联'
  }

  if (action !== '照片确认') {
    refreshSpecimenDerived(envelope)
    return ''
  }

  let evidence = envelope.photoEvidence.find((item) => item.photoId === photo.id)
  const repeated = Boolean(evidence)
  let status: PhotoEvidence['status']
  let note: string
  if (!specimenCode || !specimen) {
    status = '待匹配样品'
    note = specimenCode
      ? `未找到样品编号「${specimenCode}」，材料仍留原照片待验，等待人工匹配`
      : '照片未携带样品编号，材料仍留原照片待验，等待人工匹配'
  } else if (specimen.status === CONFIRMED) {
    // 只允许按真实发生的样品确认核销，照片动作本身不产生样品确认。
    status = '已核销'
    note = `样品「${specimenCode}」已真实确认，照片证据核销并回写样品证据待办`
  } else if (specimen.status === WITHDRAWN) {
    status = REVIEW_HOLD
    note = `样品「${specimenCode}」已撤回，不能宣称样品仍有效，材料封作留档证据等复核`
  } else {
    status = REVIEW_HOLD
    note = `样品「${specimenCode}」尚未确认，材料封作留档证据等复核，不代行样品确认`
  }

  if (evidence) {
    evidence.specimenId = specimen ? Number(specimen.id) : evidence.specimenId
    evidence.specimenCode = specimenCode || evidence.specimenCode
    evidence.status = status
    evidence.photoAction = action
    evidence.updatedAt = now
  } else {
    evidence = {
      photoId: Number(photo.id),
      photoCode,
      specimenId: specimen ? Number(specimen.id) : null,
      specimenCode: specimenCode ?? '',
      status,
      photoAction: action,
      tab: currentTab(),
      confirmedAt: now,
      updatedAt: now,
    }
    envelope.photoEvidence.push(evidence)
  }
  refreshSpecimenDerived(envelope)
  return repeated ? `重复提交已去重，沿用原照片证据关联；${note}` : note
}

/** 样品确认/撤回：只重算派生待办，绝不替照片做确认。 */
function applySpecimenSideEffect(envelope: StoreEnvelope, specimen: EntryRow, action: string): string {
  const specimenCode = String(specimen[SPECIMEN_CODE_FIELD] ?? '')
  if (action.startsWith('撤回')) {
    for (const evidence of envelope.photoEvidence) {
      if (evidence.specimenCode === specimenCode && evidence.status === '已核销') {
        evidence.status = REVIEW_HOLD
        evidence.updatedAt = new Date().toISOString()
      }
    }
    refreshSpecimenDerived(envelope)
    return '撤回后原照片核销改为留档待复核，撤回与确认结果都保留在操作流水里可追查'
  }
  if (action === '样品确认') {
    for (const evidence of envelope.photoEvidence) {
      if (
        evidence.specimenCode === specimenCode &&
        (evidence.status === REVIEW_HOLD || evidence.status === '待匹配样品')
      ) {
        evidence.status = '已核销'
        evidence.updatedAt = new Date().toISOString()
      }
    }
    refreshSpecimenDerived(envelope)
  }
  return ''
}

/** 依据最新证据集合重算每条样品/照片的派生展示字段。 */
function refreshSpecimenDerived(envelope: StoreEnvelope): void {
  const specimens = envelope.entries[SPECIMEN_MODULE] ?? []
  envelope.entries[SPECIMEN_MODULE] = specimens.map((row) => {
    const code = String(row[SPECIMEN_CODE_FIELD] ?? '')
    const links = envelope.photoEvidence.filter((item) => item.specimenCode === code)
    const pending = links.filter(
      (item) =>
        item.status === REVIEW_HOLD ||
        item.status === '待匹配样品' ||
        item.status === '照片已撤回',
    ).length
    return {
      ...row,
      [SPECIMEN_PENDING_FIELD]: pending > 0 ? `${pending} 项待复核` : '无',
      [SPECIMEN_LINKS_FIELD]: links.length
        ? links.map((item) => `${item.photoCode}（${item.status}）`).join('、')
        : '—',
    }
  })
  const photos = envelope.entries[PHOTO_MODULE] ?? []
  envelope.entries[PHOTO_MODULE] = photos.map((row) => {
    const evidence = envelope.photoEvidence.find((item) => item.photoId === row.id)
    return {
      ...row,
      [PHOTO_SPECIMEN_FIELD]: evidence?.specimenCode || '待匹配',
      [PHOTO_EVIDENCE_FIELD]: evidence?.status ?? '原照片待验',
    }
  })
}

/** 列表读取时补上派生列（只读路径，不改存储）。 */
function withDerivedColumns(key: string): EntryRow[] {
  const envelope = readEnvelope()
  return cloneRows(envelope.entries[key] ?? []).map((row) => {
    if (key === SPECIMEN_MODULE) {
      const code = String(row[SPECIMEN_CODE_FIELD] ?? '')
      const links = envelope.photoEvidence.filter((item) => item.specimenCode === code)
      const pending = links.filter(
        (item) =>
          item.status === REVIEW_HOLD ||
          item.status === '待匹配样品' ||
          item.status === '照片已撤回',
      ).length
      return {
        ...row,
        [SPECIMEN_PENDING_FIELD]: pending > 0 ? `${pending} 项待复核` : '无',
        [SPECIMEN_LINKS_FIELD]: links.length
          ? links.map((item) => `${item.photoCode}（${item.status}）`).join('、')
          : '—',
      }
    }
    const evidence = envelope.photoEvidence.find((item) => item.photoId === row.id)
    return {
      ...row,
      [PHOTO_SPECIMEN_FIELD]: evidence?.specimenCode || '待匹配',
      [PHOTO_EVIDENCE_FIELD]: evidence?.status ?? '原照片待验',
    }
  })
}

/** 从照片各字段里找形如样品编号的引用，兼容已有的 SAMPLE 编号。 */
function findSpecimenCode(photo: EntryRow): string | null {
  const known = new Set(
    (allRows()[SPECIMEN_MODULE] ?? []).map((row) => String(row[SPECIMEN_CODE_FIELD] ?? '')),
  )
  for (const value of Object.values(photo)) {
    const text = String(value ?? '')
    const hit = known.has(text) ? text : text.match(/SAMPLE-\d{4}/)?.[0]
    if (hit) {
      return hit
    }
  }
  return null
}

// ===== 操作流水 =====

export function moduleOperations(module: string): OperationRecord[] {
  return listOperationLog(module)
}

export function photoEvidenceList(): PhotoEvidence[] {
  return listPhotoEvidence()
}

/** 同一条记录是否同时存在确认与撤回两份真实结果。 */
export function hasConflict(module: string, rowId: number): boolean {
  const records = listOperationLog(module).filter(
    (item) => item.rowId === rowId && item.result === 'success',
  )
  const confirmed = records.some((item) => item.toStatus === CONFIRMED)
  const withdrawn = records.some((item) => item.toStatus === WITHDRAWN)
  return confirmed && withdrawn
}

function recordOperation(
  envelope: StoreEnvelope,
  record: Omit<OperationRecord, 'seq' | 'time' | 'tab'>,
): void {
  envelope.seq += 1
  envelope.operationLog.push({
    ...record,
    seq: envelope.seq,
    time: new Date().toISOString(),
    tab: currentTab(),
  })
}

function currentTab(): string {
  return TAB_ID
}

// 每个浏览器标签一个稳定标识，流水里能看出操作来自哪一页。
const TAB_ID = `tab-${Math.random().toString(36).slice(2, 8)}`

function cloneRows(rows: EntryRow[]): EntryRow[] {
  return JSON.parse(JSON.stringify(rows)) as EntryRow[]
}

// ===== 导出与概览（原有能力保持不变） =====

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `﻿${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}
