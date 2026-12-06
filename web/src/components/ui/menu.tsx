import { Menu as BaseMenu } from '@base-ui/react/menu';
import type { ComponentProps, ReactNode } from 'react';

export function Menu({ trigger, children, side = 'right', align = 'end', sideOffset = 8, anchor, onOpenChange, label, finalFocus, popupProps }: {
  trigger: ReactNode; children: ReactNode; side?: 'right' | 'bottom' | 'top'; align?: 'start' | 'center' | 'end';
  /** The gap in pixels between the popup and what it is placed against. */
  sideOffset?: number;
  /** What the popup is placed against, when not its trigger, such as the row a ⋯ acts on (Base UI's `anchor`). */
  anchor?: ComponentProps<typeof BaseMenu.Positioner>['anchor'];
  /** Runs as the menu opens or closes, before its items render. */
  onOpenChange?: (open: boolean) => void;
  /** The popup's accessible name, when the trigger's own name does not fit it. */
  label?: string;
  /** Where focus goes as the menu closes, when not back to its trigger (Base UI's `finalFocus`). */
  finalFocus?: ComponentProps<typeof BaseMenu.Popup>['finalFocus'];
  /** Additional semantic data attributes spread onto the menu popup element. */
  popupProps?: Readonly<Record<`data-${string}`, string | undefined>>;
}) {
  return (
    <BaseMenu.Root onOpenChange={onOpenChange ? (open) => onOpenChange(open) : undefined}>
      {trigger}
      <BaseMenu.Portal>
        <BaseMenu.Positioner side={side} sideOffset={sideOffset} align={align} anchor={anchor} className="menu-positioner">
          <BaseMenu.Popup className="menu-popup" aria-label={label} finalFocus={finalFocus} {...popupProps}>{children}</BaseMenu.Popup>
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
