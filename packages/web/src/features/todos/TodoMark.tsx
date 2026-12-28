import type React from "react";
import { useAppStore } from "../../store/appStore";
import { Icon } from "../../components/Icon";
import { findTodo, type TodoSource } from "./todos";

/** 某来源是否已在待办里（用于按钮状态） */
export function useTodoMarked(source: TodoSource | null | undefined): boolean {
  return useAppStore((s) => !!findTodo(s.todos, source));
}

/**
 * 原处轻量标识：已加入待办时显示的小书签，不占操作位置。
 * `removable` 用于文件/文档卡片：点图标直接移出对应待办（不触发预览、跳转），其余处保持不可点。
 */
export function TodoMark({
  source,
  className,
  removable = false,
}: {
  source: TodoSource | null | undefined;
  className?: string;
  removable?: boolean;
}) {
  const marked = useTodoMarked(source);
  if (!source || !marked) return null;
  if (!removable) {
    return (
      <span
        className={`todoMark${className ? ` ${className}` : ""}`}
        title="已加入待办"
        aria-label="已加入待办"
      >
        <Icon name="bookmark" />
      </span>
    );
  }
  const remove = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    const state = useAppStore.getState();
    const todo = findTodo(state.todos, source);
    if (todo) void state.removeTodo(todo.id);
  };
  // 指针事件不向外冒泡：避免行/消息的长按或右键菜单与卡片点击处理器被带动
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();
  return (
    <button
      type="button"
      className={`todoMark todoMarkBtn${className ? ` ${className}` : ""}`}
      title="移出待办"
      aria-label="移出待办"
      onClick={remove}
      onPointerDown={stop}
      onPointerUp={stop}
      onPointerCancel={stop}
      onContextMenu={stop}
      onKeyDown={stop}
    >
      <Icon name="bookmark" />
    </button>
  );
}
