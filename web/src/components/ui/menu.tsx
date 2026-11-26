import { Menu as BaseMenu } from '@base-ui/react/menu';
import type { ReactNode } from 'react';

export function Menu({ trigger, children }: { trigger: ReactNode; children: ReactNode }) {
  return (
    <BaseMenu.Root>
      {trigger}
      <BaseMenu.Portal>
        <BaseMenu.Positioner side="right" sideOffset={8} align="end" className="menu-positioner">
          <BaseMenu.Popup className="menu-popup">{children}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export const MenuTrigger = BaseMenu.Trigger;
export const MenuItem = BaseMenu.Item;
