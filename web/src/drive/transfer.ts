import type { DragEvent } from 'react';
import type { Item } from './listing';

export type DropTargetProps = {
  'data-drive-drop'?: boolean;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
};

export function canTransferTo(items: readonly Pick<Item, 'id' | 'parent_id'>[], destination: string | undefined, ancestors: readonly string[]) {
  return items.length > 0 && items.length <= 100 && items.every((item) =>
    item.id !== destination && !ancestors.includes(item.id) && item.parent_id !== destination);
}
