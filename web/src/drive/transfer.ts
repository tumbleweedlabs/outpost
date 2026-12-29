import type { DragEvent } from 'react';
import type { Item } from './listing';

export type DropTargetProps = {
  'data-drive-drop'?: boolean;
  onDragOver: (event: DragEvent) => void;
  onDragLeave: (event: DragEvent) => void;
  onDrop: (event: DragEvent) => void;
};

export function canTransferTo(
  items: readonly (Pick<Item, 'id' | 'parent_id'> & Partial<Pick<Item, 'kind' | 'path'>>)[],
  destination: string | undefined,
  ancestors: readonly string[],
  operation: 'move' | 'copy' = 'move',
) {
  const dest = destination || undefined;
  return (
    items.length > 0 &&
    items.length <= 100 &&
    items.every((item) => {
      if (operation === 'move' && item.kind === 'folder' && item.path === 'Notes') return false;
      return (
        item.id !== dest && !ancestors.includes(item.id) && (item.parent_id || undefined) !== dest
      );
    })
  );
}
