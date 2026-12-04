<template>
  <section class="trace-panel">
    <header class="trace-head">
      <h3>本机操作留痕与证据待办</h3>
      <span class="trace-hint">同一浏览器的多个标签共用本机数据，所有确认与撤回都留底可追查</span>
    </header>

    <div v-if="meta.key === 'specimen'" class="evidence-block">
      <h4>样品证据待办（由现场拍照确认回写）</h4>
      <table class="data-table">
        <thead>
          <tr>
            <th>样品编号</th>
            <th>照片编号</th>
            <th>证据状态</th>
            <th>来源标签</th>
            <th>最近更新</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in evidenceRows" :key="`${item.photoId}-${item.specimenCode}`">
            <td>{{ item.specimenCode || '待匹配' }}</td>
            <td>{{ item.photoCode }}</td>
            <td>
              <span :class="['evidence-tag', evidenceClass(item.status)]">{{ item.status }}</span>
            </td>
            <td>{{ item.tab }}</td>
            <td>{{ formatTime(item.updatedAt) }}</td>
          </tr>
          <tr v-if="!evidenceRows.length">
            <td colspan="5" class="empty-state">暂无照片证据，现场拍照确认后自动回写</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div v-if="meta.key === 'photo'" class="evidence-block">
      <h4>照片证据清单（与样品核对清单同步）</h4>
      <table class="data-table">
        <thead>
          <tr>
            <th>照片编号</th>
            <th>关联样品编号</th>
            <th>证据状态</th>
            <th>确认时间</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="item in evidenceRows" :key="item.photoId">
            <td>{{ item.photoCode }}</td>
            <td>{{ item.specimenCode || '待匹配' }}</td>
            <td>
              <span :class="['evidence-tag', evidenceClass(item.status)]">{{ item.status }}</span>
            </td>
            <td>{{ formatTime(item.confirmedAt) }}</td>
          </tr>
          <tr v-if="!evidenceRows.length">
            <td colspan="4" class="empty-state">暂无留档材料，照片确认后在此登记，重复提交不重复登记</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="evidence-block">
      <h4>操作流水（{{ operations.length }} 条，新的在上）</h4>
      <table class="data-table">
        <thead>
          <tr>
            <th>序号</th>
            <th>时间</th>
            <th>来源标签</th>
            <th>业务编号</th>
            <th>动作</th>
            <th>状态变化</th>
            <th>结果</th>
            <th>说明</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="item in reversedOperations"
            :key="item.seq"
            :data-testid="`op-${item.seq}`"
            :class="{ 'op-conflict': isConflictRow(item) }"
          >
            <td>{{ item.seq }}</td>
            <td>{{ formatTime(item.time) }}</td>
            <td>{{ item.tab }}</td>
            <td>{{ item.businessKey }}</td>
            <td>{{ item.action }}</td>
            <td>{{ item.fromStatus }} → {{ item.toStatus }}</td>
            <td>
              <span :class="['result-tag', item.result === 'success' ? 'ok' : 'rejected']">
                {{ item.result === 'success' ? '已执行' : '已拦截' }}
              </span>
              <span v-if="isConflictRow(item)" class="conflict-tag">确认/撤回冲突</span>
            </td>
            <td>{{ item.note || '—' }}</td>
          </tr>
          <tr v-if="!operations.length">
            <td colspan="8" class="empty-state">暂无本机操作记录</td>
          </tr>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import {
  hasConflict,
  moduleMeta,
  moduleOperations,
  photoEvidenceList,
} from '@/api/local-service'

const props = defineProps<{ moduleKey: string; refreshKey: number }>()

// refreshKey 变化或跨标签 storage 事件触发时，computed 重新求值拿到最新数据。
void props.refreshKey

const meta = moduleMeta(props.moduleKey)

const operations = computed(() => moduleOperations(props.moduleKey))
// 样品侧与照片侧都展示全部证据（含照片已撤回的留痕），撤回记录同样可追查，不做隐藏。
const evidenceRows = computed(() => photoEvidenceList())
const reversedOperations = computed(() => [...operations.value].reverse())

const conflictIds = computed(() => {
  const ids = new Set<number>()
  for (const item of operations.value) {
    if (hasConflict(props.moduleKey, item.rowId)) {
      ids.add(item.rowId)
    }
  }
  return ids
})

function isConflictRow(item: { rowId: number }): boolean {
  return conflictIds.value.has(item.rowId)
}

function evidenceClass(status: string): string {
  if (status === '已核销') return 'evidence-ok'
  if (status === '留档待复核') return 'evidence-review'
  if (status === '照片已撤回') return 'evidence-withdrawn'
  return 'evidence-pending'
}

function formatTime(value: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  const pad = (part: number) => String(part).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}
</script>

<style scoped>
.trace-panel {
  margin-top: 18px;
  background: #fff;
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 14px 16px;
}
.trace-head {
  display: flex;
  align-items: baseline;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 8px;
}
.trace-head h3 {
  margin: 0;
  font-size: 16px;
}
.trace-hint {
  color: var(--muted);
  font-size: 12px;
}
.evidence-block {
  margin-top: 12px;
}
.evidence-block h4 {
  margin: 0 0 8px;
  font-size: 13px;
  color: #344e40;
}
.evidence-tag,
.result-tag,
.conflict-tag {
  display: inline-block;
  border-radius: 999px;
  padding: 2px 10px;
  font-size: 12px;
  white-space: nowrap;
}
.evidence-ok,
.result-tag.ok {
  background: #dcf5e7;
  color: #17643a;
}
.evidence-review {
  background: #fdf0d9;
  color: #9a6208;
}
.evidence-pending {
  background: #e6edf5;
  color: #31507a;
}
.evidence-withdrawn,
.result-tag.rejected {
  background: #fbe1df;
  color: #9b2620;
}
.conflict-tag {
  background: #f3e0ff;
  color: #6d28d9;
  margin-left: 6px;
}
.op-conflict {
  background: #fbf5ff;
}
</style>
