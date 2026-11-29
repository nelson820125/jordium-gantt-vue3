<script setup lang="ts">
import { ref, onMounted, onUnmounted, useSlots, computed, inject, provide } from 'vue'
import type { StyleValue, Slots } from 'vue'
import TaskRow from './taskRow/TaskRow.vue'
import { useI18n } from '../../composables/useI18n'
import { useViewMode } from '../../composables/useViewMode'
import type { Task } from '../../models/classes/Task'
import type { Resource } from '../../models/classes/Resource'
import type { TaskListConfig, TaskListColumnConfig } from '../../models/configs/TaskListConfig'
import { DEFAULT_TASK_LIST_COLUMNS } from '../../models/configs/TaskListConfig'
import { DEFAULT_RESOURCE_LIST_COLUMNS } from '../../models/configs/ResourceListConfig'
import { useTaskRowDrag } from '../../composables/useTaskRowDrag'
import { useTaskListColumns } from './composables/taskList/useTaskListColumns'
import { useTaskListLayout } from './composables/taskList/useTaskListLayout'
import { useTaskListResize } from './composables/taskList/useTaskListResize'
import { useTaskListEventHandlers } from './composables/taskList/useTaskListEventHandlers'
import { updateParentTasksData } from './composables/taskList/useTaskParentCalculation'

interface Props {
  tasks?: Task[]
  useDefaultDrawer?: boolean
  taskListConfig?: TaskListConfig
  taskListColumnRenderMode?: 'default' | 'declarative'
  enableTaskRowMove?: boolean
  taskListRowClassName?: string | ((row: Task, rowIndex: number) => string)
  taskListRowStyle?: StyleValue | ((row: Task, rowIndex: number) => StyleValue)
  enableParentTaskAutoSchedule?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  taskListColumnRenderMode: 'default',
})

const emit = defineEmits<{
  'task-collapse-change': [task: Task]
  'start-timer': [task: Task]
  'stop-timer': [task: Task]
  'add-predecessor': [task: Task]
  'add-successor': [task: Task]
  delete: [task: Task, deleteChildren?: boolean]
  'task-row-moved': [
    payload: {
      draggedTask: Task
      targetTask: Task
      position: 'after' | 'child'
      oldParent: Task | null
      newParent: Task | null
    },
  ]
  'resource-click': [resource: Resource] // v1.9.0 资源行点击事件
}>()

const slots = useSlots()
const hasRowSlot = computed(() => Boolean(slots['custom-task-content']))

// v1.9.9 使用useViewMode统一管理视图模式状态
const { viewMode, dataSource, listConfig } = useViewMode()

// 从 GanttChart 注入列级 slots
const columnSlots = inject<Slots>('gantt-column-slots', {})

// 多语言支持
const { t } = useI18n()

// v1.9.0 根据视图模式获取默认列配置
const getDefaultColumns = computed(() => {
  if (viewMode.value === 'resource') {
    return DEFAULT_RESOURCE_LIST_COLUMNS as unknown as TaskListColumnConfig[]
  }
  return DEFAULT_TASK_LIST_COLUMNS
})

// v1.9.0 根据视图模式和inject的配置计算最终列配置
const finalColumnsConfig = computed(() => {
  // 优先使用inject的配置，否则使用props
  const config = listConfig.value || props.taskListConfig
  return config?.columns || getDefaultColumns.value
})

// 使用声明式列管理 composable
const { declarativeColumns, getColumnWidthStyle: getDeclarativeColumnWidth } = useTaskListColumns(
  computed(() => props.taskListColumnRenderMode || 'default'),
  slots,
  finalColumnsConfig.value as TaskListColumnConfig[]
)

// 计算实际使用的列配置
/**
 * fixed 排序优先级：left/true=0, 普通=1, right=2
 * 保证固定列在各自方向的列组内仍维持用户配置的相对顺序（stable sort）
 */
function fixedRank(fixed: 'left' | 'right' | boolean | undefined): number {
  if (fixed === 'left' || fixed === true) return 0
  if (fixed === 'right') return 2
  return 1
}

const columnsToUse = computed(() => {
  if (props.taskListColumnRenderMode === 'declarative') {
    // 声明式模式：fixed-left 排前，fixed-right 排后，组内保持原始顺序
    return [...declarativeColumns.value].sort(
      (a, b) => fixedRank((a as any).fixed) - fixedRank((b as any).fixed)
    )
  }
  const columns = props.taskListConfig?.columns || DEFAULT_TASK_LIST_COLUMNS
  return columns.filter(col => col.visible !== false)
})

// 计算可见的列配置（仅用于默认模式）
const visibleColumns = computed(() => {
  if (props.taskListColumnRenderMode === 'declarative') {
    return [] as TaskListColumnConfig[]
  }
  // 默认模式：fixed-left 排前（name 列固定在外层硬编码，此处为其余动态列）
  // 过滤掉 type/key 为 'name' 的列配置：外层模板始终单独硬编码渲染名称列（.col-name.col-fixed），
  // 若消费方传入的列配置中也包含 name 列会导致名称重复显示两次
  const cols = finalColumnsConfig.value.filter(
    col => col.visible !== false && col.type !== 'name' && col.key !== 'name'
  )
  return [...cols].sort((a, b) => fixedRank(a.fixed) - fixedRank(b.fixed))
})

// v1.9.0 使用注入的数据源或props.tasks
const localTasks = computed(() => {
  if (viewMode.value === 'resource') {
    // 资源视图：使用dataSource作为资源列表
    return (dataSource.value || []) as Task[]
  }
  // 任务视图：使用props.tasks
  return (props.tasks || []) as Task[]
})

// 使用布局计算 composable
const { taskListScrollTop, taskListBodyHeight, visibleTasks, startSpacerHeight, endSpacerHeight } =
  useTaskListLayout(localTasks)

// 悬停状态管理 - v1.9.0 支持资源视图中的字符串ID
const hoveredTaskId = ref<number | string | null>(null)

// ── R3: 固定列支持 ──

/** 固定列偏移信息 */
interface FixedColInfo {
  side: 'left' | 'right'
  baseOffset: number
}

/** 解析列宽为像素值 */
function resolveColWidthPx(col: { width?: number | string }, containerWidth: number): number {
  if (!col.width) return 120
  if (typeof col.width === 'number') return col.width
  const trimmed = (col.width as string).trim()
  if (trimmed.endsWith('%')) {
    return Math.floor((containerWidth * parseFloat(trimmed)) / 100)
  }
  return parseFloat(trimmed) || 120
}

/** 名称列宽度（col-name 在 CSS 中 flex: 2 0 300px） */
const NAME_COL_WIDTH = 300

/** 固定列偏移量表：key → { side, baseOffset }，baseOffset = 同方向前序 fixed 列宽度累加 */
const fixedColumnOffsets = computed((): Map<string, FixedColInfo> => {
  const result = new Map<string, FixedColInfo>()

  const allCols =
    props.taskListColumnRenderMode === 'declarative'
      ? (columnsToUse.value as any[])
      : (visibleColumns.value as any[])

  const containerW = cachedContainerWidth.value || 0

  // left-fixed: 从左到右累加
  // 声明式模式下起始为 0（首个左固定列即第一列），默认模式下起始为名称列宽度 300
  const isDeclarative = props.taskListColumnRenderMode === 'declarative'
  let leftAcc = isDeclarative ? 0 : NAME_COL_WIDTH
  for (const col of allCols) {
    if (col.fixed === 'left' || col.fixed === true) {
      const key = col.key || col.prop || ''
      result.set(key, { side: 'left', baseOffset: leftAcc })
      leftAcc += resolveColWidthPx(col, containerW)
    }
  }

  // right-fixed: 从右到左累加后序 right-fixed 列宽
  let rightAcc = 0
  for (let i = allCols.length - 1; i >= 0; i--) {
    const col = allCols[i]
    if (col.fixed === 'right') {
      const key = col.key || col.prop || ''
      result.set(key, { side: 'right', baseOffset: rightAcc })
      rightAcc += resolveColWidthPx(col, containerW)
    }
  }

  return result
})
provide('gantt-fixed-column-offsets', fixedColumnOffsets)

/** 名称列 header 固定样式（sticky left:0，在 .task-list-body overflow:auto 内生效） */
const getNameColHeaderStyle = () => ({
  position: 'sticky' as const,
  left: '0px',
  zIndex: 20,
  backgroundColor: 'var(--gantt-bg-secondary)',
})

/**
 * header 固定列样式。
 * header 在 .task-list-body（overflow:auto）内，CSS sticky 直接生效，
 * 与 body 行固定列共享同一滚动上下文。
 */
const getHeaderFixedStyle = (col: {
  key?: string
  prop?: string
  fixed?: 'left' | 'right' | boolean
}) => {
  if (!col.fixed) return {}
  const key = col.key || col.prop || ''
  const info = fixedColumnOffsets.value.get(key)
  if (!info) return {}

  if (info.side === 'left') {
    return {
      position: 'sticky' as const,
      left: `${info.baseOffset}px`,
      zIndex: 20,
      backgroundColor: 'var(--gantt-bg-secondary)',
    }
  }
  // right-fixed
  return {
    position: 'sticky' as const,
    right: `${info.baseOffset}px`,
    zIndex: 20,
    backgroundColor: 'var(--gantt-bg-secondary)',
  }
}

// 拖拽状态管理
const isSplitterDragging = ref(false)

// 使用容器尺寸管理 composable
const {
  taskListRef,
  taskListBodyRef,
  cachedContainerWidth,
  initializeResizeObservers,
  cleanupResizeObservers,
  updateContainerWidth,
} = useTaskListResize(isSplitterDragging, taskListScrollTop, taskListBodyHeight)

// 获取列宽度样式（百分比转像素）
const getColumnWidthStyle = (column: { width?: number | string }) => {
  // 声明式模式：使用 composable 中的方法
  if (props.taskListColumnRenderMode === 'declarative') {
    return getDeclarativeColumnWidth(column, cachedContainerWidth.value)
  }

  // 默认模式：原有逻辑
  if (!column.width) return {}

  let widthPx: string

  // 如果是百分比，转换为像素
  if (typeof column.width === 'string' && column.width.includes('%')) {
    const containerWidth = cachedContainerWidth.value || 0
    if (containerWidth > 0) {
      const percentage = parseFloat(column.width) / 100
      const pixels = Math.floor(containerWidth * percentage)
      widthPx = `${pixels}px`
    } else {
      return {} // 容器宽度未知时返回空
    }
  } else {
    // 像素值
    widthPx = `${column.width}px`
  }

  return {
    flex: `0 0 ${widthPx}`,
    minWidth: widthPx,
    maxWidth: widthPx,
  }
}

// 使用事件处理 composable
const {
  handleTaskRowHover,
  handleTaskRowDoubleClick,
  handleTaskListScroll,
  handleTaskRowContextMenu,
  registerEventListeners,
  unregisterEventListeners,
} = useTaskListEventHandlers({
  tasks: localTasks,
  hoveredTaskId,
  isSplitterDragging,
  taskListScrollTop,
  taskListBodyRef,
  updateContainerWidth,
  enableParentTaskAutoSchedule: computed(() => props.enableParentTaskAutoSchedule ?? true),
})

function toggleCollapse(task: Task) {
  task.collapsed = !task.collapsed
  emit('task-collapse-change', task)
}

// 处理TaskRow计时事件向上传递
const handleStartTimer = (task: Task) => {
  emit('start-timer', task)
}
const handleStopTimer = (task: Task) => {
  emit('stop-timer', task)
}

// 处理添加前置任务事件
const handleAddPredecessor = (task: Task) => {
  emit('add-predecessor', task)
}

// 处理添加后置任务事件
const handleAddSuccessor = (task: Task) => {
  emit('add-successor', task)
}

const handleTaskDelete = (task: Task, deleteChildren?: boolean) => {
  emit('delete', task, deleteChildren)
}

// 处理TaskRow拖拽移动事件
const handleTaskRowMoved = (payload: {
  draggedTask: Task
  targetTask: Task
  position: 'after' | 'child'
}) => {
  const { draggedTask, targetTask, position } = payload

  if (!props.tasks) return

  emit('task-row-moved', {
    draggedTask,
    targetTask,
    position,
    oldParent: null,
    newParent: null,
  })
}

// v1.9.0 处理资源行点击事件

// 全局拖拽管理器
const { startDrag, handleDragOver } = useTaskRowDrag({
  enabled: props.enableTaskRowMove ?? false,
  onDrop: (draggedTask, targetTask, position) => {
    handleTaskRowMoved({ draggedTask, targetTask, position })
  },
})

onMounted(async () => {
  // 初始化 ResizeObserver 监听容器宽度变化
  initializeResizeObservers()

  // 注册全局事件监听器
  registerEventListeners()

  // 初始化时计算父级任务的进度和日期范围（禁用自动调度时跳过日期覆写）
  updateParentTasksData(props.tasks, !(props.enableParentTaskAutoSchedule ?? true))
})

onUnmounted(() => {
  // 清理 ResizeObserver
  cleanupResizeObservers()

  // 注销全局事件监听器
  unregisterEventListeners()
})

// 暴露 header DOM 的 scrollWidth，供 GanttChart 计算 maxWidth
defineExpose({
  getHeaderScrollWidth: (): number | null => {
    const header = taskListRef.value?.querySelector('.task-list-header') as HTMLElement | null
    if (!header) return null
    const w = header.scrollWidth
    return w > 0 ? w : null
  },
})
</script>

<template>
  <div ref="taskListRef" class="task-list">
    <div ref="taskListBodyRef" class="task-list-body" @scroll="handleTaskListScroll">
      <div class="task-list-header">
        <!-- 声明式模式 -->
        <template v-if="taskListColumnRenderMode === 'declarative'">
          <div
            v-for="(column, index) in columnsToUse"
            :key="index"
            class="col"
            :class="[
              column.cssClass,
              {
                'col-fixed':
                  index === 0 || (column as any).fixed === 'left' || (column as any).fixed === true,
                'col-fixed-right': (column as any).fixed === 'right',
              },
            ]"
            :style="{
              ...getColumnWidthStyle(column),
              justifyContent:
                (column as any).align === 'center'
                  ? 'center'
                  : (column as any).align === 'right'
                    ? 'flex-end'
                    : 'flex-start',
              textAlign: (column as any).align || 'left',
              ...(index === 0 && !(column as any).fixed
                ? {
                    position: 'sticky' as const,
                    left: '0px',
                    zIndex: 20,
                    backgroundColor: 'var(--gantt-bg-secondary)',
                  }
                : getHeaderFixedStyle(column as any)),
            }"
          >
            <template v-if="(column as any).headerSlot">
              <component :is="(column as any).headerSlot" />
            </template>
            <template v-else>
              {{ (column as any).label }}
            </template>
          </div>
        </template>

        <!-- 默认模式 -->
        <template v-else>
          <div class="col col-name col-fixed" :style="getNameColHeaderStyle()">
            <template v-if="columnSlots['header-name']">
              <component :is="columnSlots['header-name']" />
            </template>
            <template v-else>
              {{
                viewMode === 'resource'
                  ? (t as any).resourceName || '资源名称'
                  : (t as any).taskName || '任务名称'
              }}
            </template>
          </div>
          <div
            v-for="column in visibleColumns"
            :key="(column as TaskListColumnConfig).key"
            class="col"
            :class="[
              (column as TaskListColumnConfig).cssClass ||
                `col-${(column as TaskListColumnConfig).key}`,
              {
                'col-fixed':
                  (column as TaskListColumnConfig).fixed === 'left' ||
                  (column as TaskListColumnConfig).fixed === true,
                'col-fixed-right': (column as TaskListColumnConfig).fixed === 'right',
              },
            ]"
            :style="{
              ...getColumnWidthStyle(column),
              ...getHeaderFixedStyle(column as TaskListColumnConfig),
            }"
          >
            <template v-if="columnSlots[`header-${(column as TaskListColumnConfig).key}`]">
              <component :is="columnSlots[`header-${(column as TaskListColumnConfig).key}`]" />
            </template>
            <template v-else>
              {{
                (t as any)[(column as TaskListColumnConfig).key] ||
                (column as TaskListColumnConfig).label
              }}
            </template>
          </div>
        </template>
      </div>

      <div class="task-list-body-inner">
        <div class="task-list-body-spacer" :style="{ height: `${startSpacerHeight}px` }"></div>

        <TaskRow
          v-for="{ task, level, rowIndex } in visibleTasks"
          :key="task.id"
          v-memo="[
            task.id,
            task.name,
            task.collapsed,
            hoveredTaskId === task.id,
            task.startDate,
            task.endDate,
            task.progress,
          ]"
          :task="task"
          :level="level"
          :row-index="rowIndex"
          :is-hovered="hoveredTaskId === task.id"
          :hovered-task-id="hoveredTaskId"
          :on-hover="handleTaskRowHover"
          :columns="
            taskListColumnRenderMode === 'declarative'
              ? []
              : (visibleColumns as TaskListColumnConfig[])
          "
          :declarative-columns="
            taskListColumnRenderMode === 'declarative' ? columnsToUse : undefined
          "
          :render-mode="taskListColumnRenderMode"
          :get-column-width-style="getColumnWidthStyle"
          :disable-children-render="true"
          :show-task-icon="props.taskListConfig?.showTaskIcon"
          :enable-drag="props.enableTaskRowMove"
          :drag-start="startDrag"
          :drag-over="handleDragOver"
          :task-list-row-class-name="props.taskListRowClassName"
          :task-list-row-style="props.taskListRowStyle"
          @toggle="toggleCollapse"
          @dblclick="handleTaskRowDoubleClick"
          @contextmenu="handleTaskRowContextMenu"
          @start-timer="handleStartTimer"
          @stop-timer="handleStopTimer"
          @add-predecessor="handleAddPredecessor"
          @add-successor="handleAddSuccessor"
          @delete="handleTaskDelete"
        >
          <template v-if="hasRowSlot" #custom-task-content="rowScope">
            <slot name="custom-task-content" v-bind="rowScope" />
          </template>
          <template
            v-if="slots['task-list-context-menu']"
            #task-list-context-menu="contextMenuScope"
          >
            <slot name="task-list-context-menu" v-bind="contextMenuScope" />
          </template>
        </TaskRow>

        <div class="task-list-body-spacer" :style="{ height: `${endSpacerHeight}px` }"></div>
      </div>
    </div>
  </div>
</template>

<style scoped>
@import '../../styles/theme-variables.css';
@import '../../styles/list.css';

.task-list {
  width: 100%;
  height: 100%;
  font-size: 14px;
  color: var(--gantt-text-primary);
  background: var(--gantt-bg-primary);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.task-list-header {
  display: flex;
  background: var(--gantt-bg-secondary);
  border-bottom: 1px solid var(--gantt-border-medium);
  font-weight: 700;
  padding: 0;
  height: 80px;
  box-sizing: border-box; /* border-bottom 计入 80px 内，与 .timeline-header 的 80px 总高对齐，避免出现 1px 表头错位 */
  align-items: center;
  width: max-content;
  flex-shrink: 0;
  /* sticky 在 .task-list-body（overflow:auto）内生效 */
  position: sticky;
  top: 0;
  z-index: 20; /* 高于 .task-row:hover 的 z-index:10，防止悬停行覆盖 header */
}

.task-list-header .col {
  justify-content: center;
  font-weight: 700;
  background: var(--gantt-bg-secondary);
  color: var(--gantt-text-header);
  border-right-color: var(--gantt-border-medium);
  padding: 0 10px;
  box-sizing: border-box;
}

.task-list-body {
  width: 100%;
  flex: 1;
  overflow: auto;

  scrollbar-width: none;

  &:hover {
    scrollbar-width: thin;
    scrollbar-color: var(--gantt-scrollbar-thumb) transparent;
  }
}

/* 内部内容撑开水平滚动 */
.task-list-body-inner {
  width: max-content;
}

.task-list-body-spacer {
  width: 100%;
}

.task-list-body::-webkit-scrollbar {
  width: 8px;
  height: 8px;
}

.task-list-body::-webkit-scrollbar-track {
  background: transparent;
}

.task-list-body::-webkit-scrollbar-thumb {
  background-color: var(--gantt-scrollbar-thumb);
  border-radius: 4px;
  border: 2px solid transparent;
  background-clip: content-box;
}

.task-list-body::-webkit-scrollbar-thumb:hover {
  background-color: var(--gantt-scrollbar-thumb-hover);
}

.task-list-body::-webkit-scrollbar-corner {
  background: transparent;
}
</style>
