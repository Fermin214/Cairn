import { useState } from 'react';
import type { ReactNode } from 'react';
import { GripVertical } from 'lucide-react';
import { DndContext, DragOverlay, KeyboardSensor, PointerSensor, closestCenter, pointerWithin, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, arrayMove, rectSortingStrategy, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

function SortableRow({ id, render }: { id: string; render(handle: ReactNode): ReactNode }) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } = useSortable({ id });
  return <div className="sortable-row" ref={setNodeRef} data-dragging={isDragging || undefined}
    style={{ transform: isDragging ? undefined : CSS.Translate.toString(transform), transition }}>
    {render(<button type="button" ref={setActivatorNodeRef} {...attributes} {...listeners} className="button icon-button drag-handle" aria-label="拖动排序"><GripVertical size={19} /></button>)}
  </div>;
}

export function SortableList<T>({ items, identify, onChange, render, grid = false }: {
  items: T[]; identify(item: T): string; onChange(items: T[]): void; render(item: T, index: number, handle: ReactNode): ReactNode; grid?: boolean;
}) {
  const [activeId, setActiveId] = useState<string>();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const ids = items.map(identify);
  const activeIndex = activeId === undefined ? -1 : ids.indexOf(activeId);
  return <DndContext sensors={sensors} collisionDetection={grid ? args => {
    const hits = pointerWithin(args);
    return hits.length ? hits : closestCenter(args);
  } : closestCenter} accessibility={{
    screenReaderInstructions: { draggable: '按空格拿起，方向键移动，再按空格放下。' },
    announcements: { onDragStart: () => '已拿起条目', onDragOver: ({ over }) => over ? `移至第 ${ids.indexOf(String(over.id)) + 1} 项` : '',
      onDragEnd: () => '已放下条目', onDragCancel: () => '已取消排序' },
  }} onDragStart={({ active }) => setActiveId(String(active.id))} onDragCancel={() => setActiveId(undefined)} onDragEnd={({ active, over }) => {
    setActiveId(undefined);
    if (over && active.id !== over.id) onChange(arrayMove(items, ids.indexOf(String(active.id)), ids.indexOf(String(over.id))));
  }}><SortableContext items={ids} strategy={grid ? rectSortingStrategy : verticalListSortingStrategy}>
    {items.map((item, index) => <SortableRow key={ids[index]} id={ids[index]} render={handle => render(item, index, handle)} />)}
  </SortableContext>
    <DragOverlay className="sortable-row sortable-overlay" style={{ pointerEvents: 'none' }}>
      {activeIndex >= 0 && <div className="sortable-overlay-content" aria-hidden="true" inert>
        {render(items[activeIndex], activeIndex, <span className="button icon-button drag-handle"><GripVertical size={19} /></span>)}
      </div>}
    </DragOverlay>
  </DndContext>;
}
