import { Menu as BaseMenu } from '@base-ui/react/menu';
import type { ComponentProps, ReactNode } from 'react';

export function Menu({ trigger, children, side = 'right', align = 'end' }: {
  trigger: ReactNode; children: ReactNode; side?: 'right' | 'bottom'; align?: 'start' | 'center' | 'end';
}) {
  return (
    <BaseMenu.Root>
      {trigger}
      <BaseMenu.Portal>
        <BaseMenu.Positioner side={side} sideOffset={8} align={align} className="menu-positioner">
          <BaseMenu.Popup className="menu-popup">{children}</BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.Root>
  );
}

export const MenuTrigger = BaseMenu.Trigger;
export const MenuItem = BaseMenu.Item;
/** A menu item that is a link, such as a download. The menu closes on click. */
export function MenuLinkItem({ closeOnClick = true, ...props }: ComponentProps<typeof BaseMenu.LinkItem>) {
  return <BaseMenu.LinkItem closeOnClick={closeOnClick} {...props} />;
}
/** A menu item that turns a setting on or off; pair it with MenuCheckboxIndicator. */
export const MenuCheckboxItem = BaseMenu.CheckboxItem;
export const MenuCheckboxIndicator = BaseMenu.CheckboxItemIndicator;
export const MenuSeparator = BaseMenu.Separator;
/** One choice of several, such as a layout; pair each item with MenuRadioIndicator. */
export const MenuRadioGroup = BaseMenu.RadioGroup;
export const MenuRadioItem = BaseMenu.RadioItem;
export const MenuRadioIndicator = BaseMenu.RadioItemIndicator;
