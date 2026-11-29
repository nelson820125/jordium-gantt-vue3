import type { Ref } from 'vue'
import type { Task } from '../../../../models/classes/Task'
import { updateParentTasksData, getAllTasks } from './useTaskParentCalculation'
import type { ComputedRef } from 'vue'

/**
 * TaskList 事件处理逻辑
 * 负责处理各种全局事件的监听和响应
 */

export interface TaskListEventHandlersOptions {
  tasks: Ref<Task[]>
  hoveredTaskId: Ref<number | string | null>
  isSplitterDragging: Ref<boolean>
  taskListScrollTop: Ref<number>
  taskListBodyRef: Ref<HTMLElement | null>
  updateContainerWidth: () => void
  onTaskUpdate?: (task: Task) => void
  enableParentTaskAutoSchedule?: Ref<boolean> | ComputedRef<boolean>
}

export function useTaskListEventHandlers(options: TaskListEventHandlersOptions) {
  const {
    tasks,
    hoveredTaskId,
    isSplitterDragging,
    taskListScrollTop,
    taskListBodyRef,
    updateContainerWidth,
    onTaskUpdate,
    enableParentTaskAutoSchedule,
  } = options

  // ==================== 悬停事件处理 ====================

  const handleTaskRowHover = (taskId: number | string | null) => {
    if (isSplitterDragging.value) {
      return
    }

    hoveredTaskId.value = taskId
    window.dispatchEvent(
      new CustomEvent('task-list-hover', {
        detail: taskId,
      })
    )
  }

  const handleTimelineHover = (event: CustomEvent) => {
    hoveredTaskId.value = event.detail
  }

  // ==================== 双击事件处理 ====================

  const handleTaskRowDoubleClick = (task: Task) => {
    if (task.type === 'milestone' || task.type === 'milestone-group') {
      return
    }

    window.dispatchEvent(
      new CustomEvent('task-row-double-click', {
        detail: task,
      })
    )
  }

  // ==================== 任务数据更新事件 ====================

  const updateTaskData = (updatedTask: Task) => {
    if (!tasks.value) return

    const updateTaskInTree = (taskList: Task[]): boolean => {
      for (const task of taskList) {
        if (task.id === updatedTask.id) {
          Object.assign(task, updatedTask)
          if (updatedTask.children === undefined) {
            // 保持原来的 children
          }
          return true
        }
        if (task.children && updateTaskInTree(task.children)) {
          return true
        }
      }
      return false
    }

    updateTaskInTree(tasks.value)
    const skipDateRange = !(enableParentTaskAutoSchedule?.value ?? true)
    updateParentTasksData(tasks.value, skipDateRange)

    // 调用回调通知外部
    if (onTaskUpdate) {
      onTaskUpdate(updatedTask)
    }
  }

  const handleTaskUpdated = (event: CustomEvent) => {
    const updatedTask = event.detail
    updateTaskData(updatedTask)
  }

  const handleTaskAdded = (event: CustomEvent) => {
    const newTask = event.detail
    if (tasks.value) {
      // eslint-disable-next-line vue/no-mutating-props
      tasks.value.push(newTask)
    }
    updateParentTasksData(tasks.value)
  }

  // ==================== 任务列表请求事件 ====================

  const handleRequestTaskList = () => {
    const allTasks = getAllTasks(tasks.value)
    window.dispatchEvent(
      new CustomEvent('task-list-updated', {
        detail: allTasks,
      })
    )
  }

  // ==================== 里程碑图标变更事件 ====================

  const handleMilestoneIconChange = (event: CustomEvent) => {
    const { milestoneId, icon } = event.detail

    const updateMilestoneIcon = (taskList: Task[]) => {
      for (const task of taskList) {
        if (task.type === 'milestone-group' && task.children) {
          const milestone = task.children.find((m: Task) => m.id === milestoneId)
          if (milestone) {
            milestone.icon = icon
            return true
          }
        }
        if (task.children && updateMilestoneIcon(task.children)) {
          return true
        }
      }
      return false
    }

    updateMilestoneIcon(tasks.value)
  }

  // ==================== 滚动同步事件 ====================

  // Timeline → TaskList 同步写入的目标 scrollTop 快照：用于识别"由同步写入引发的 scroll 事件"，
  // 从而不回派（替代旧的 _isSyncingScrollFromTimeline 时序标志位；microtask 复位会早于浏览器
  // 异步派发的 scroll 事件，导致回声无法被抑制）
  let _pendingSyncScrollTopFromTimeline: number | null = null

  const handleTaskListScroll = (event: Event) => {
    const target = event.target as HTMLElement
    if (!target) return

    const scrollTop = target.scrollTop
    taskListScrollTop.value = scrollTop

    // 若本次 scroll 事件正是由 Timeline → TaskList 的同步写入引起的（scrollTop 与快照一致），
    // 清空快照并返回，不反向派发，避免 2 跳循环
    if (_pendingSyncScrollTopFromTimeline !== null) {
      const pending = _pendingSyncScrollTopFromTimeline
      _pendingSyncScrollTopFromTimeline = null
      if (Math.abs(scrollTop - pending) <= 1) {
        return
      }
    }

    // 滚动时关闭所有右键菜单
    window.dispatchEvent(new CustomEvent('close-all-taskbar-menus'))

    window.dispatchEvent(
      new CustomEvent('task-list-vertical-scroll', {
        detail: { scrollTop },
      })
    )
  }

  const handleTimelineVerticalScroll = (event: CustomEvent) => {
    const { scrollTop } = event.detail
    const taskListBodyElement = taskListBodyRef.value

    taskListScrollTop.value = scrollTop

    if (taskListBodyElement && Math.abs(taskListBodyElement.scrollTop - scrollTop) > 1) {
      // 记录本次写入的目标值，供 handleTaskListScroll 识别回声
      _pendingSyncScrollTopFromTimeline = scrollTop
      taskListBodyElement.scrollTop = scrollTop
    }
  }

  // ==================== 右键菜单事件 ====================

  const handleTaskRowContextMenu = (event: { task: Task; position: { x: number; y: number } }) => {
    try {
      window.dispatchEvent(
        new CustomEvent('context-menu', {
          detail: event,
        })
      )
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('TaskList - Failed to dispatch context-menu event', error)
    }
  }

  // ==================== Splitter 拖拽事件 ====================

  const handleSplitterDragStart = () => {
    isSplitterDragging.value = true
  }

  const handleSplitterDragEnd = () => {
    isSplitterDragging.value = false
    // 拖拽结束后，手动更新一次容器宽度，触发列宽重新计算
    updateContainerWidth()
  }

  // ==================== 事件监听器注册和清理 ====================

  const registerEventListeners = () => {
    window.addEventListener('task-updated', handleTaskUpdated as EventListener)
    window.addEventListener('task-added', handleTaskAdded as EventListener)
    window.addEventListener('request-task-list', handleRequestTaskList as EventListener)
    window.addEventListener('timeline-task-hover', handleTimelineHover as EventListener)
    window.addEventListener(
      'timeline-vertical-scroll',
      handleTimelineVerticalScroll as EventListener
    )
    window.addEventListener('milestone-icon-changed', handleMilestoneIconChange as EventListener)
    window.addEventListener('splitter-drag-start', handleSplitterDragStart as EventListener)
    window.addEventListener('splitter-drag-end', handleSplitterDragEnd as EventListener)
  }

  const unregisterEventListeners = () => {
    window.removeEventListener('task-updated', handleTaskUpdated as EventListener)
    window.removeEventListener('task-added', handleTaskAdded as EventListener)
    window.removeEventListener('request-task-list', handleRequestTaskList as EventListener)
    window.removeEventListener('timeline-task-hover', handleTimelineHover as EventListener)
    window.removeEventListener(
      'timeline-vertical-scroll',
      handleTimelineVerticalScroll as EventListener
    )
    window.removeEventListener('milestone-icon-changed', handleMilestoneIconChange as EventListener)
    window.removeEventListener('splitter-drag-start', handleSplitterDragStart as EventListener)
    window.removeEventListener('splitter-drag-end', handleSplitterDragEnd as EventListener)
  }

  return {
    // 事件处理函数
    handleTaskRowHover,
    handleTaskRowDoubleClick,
    handleTaskListScroll,
    handleTaskRowContextMenu,

    // 生命周期方法
    registerEventListeners,
    unregisterEventListeners,
  }
}
