/*
 * IconButton: an icon button whose tooltip shows its label and shortcut.
 *
 *   <IconButton icon={Archive} label="Archive" shortcut="e" onClick={archive} />
 *   <IconButton icon={Trash2} label="Delete" tone="danger" onClick={remove} />
 *
 * The label is always the button's accessible name. Inside an
 * `<IconToolbar>`, the label also shows beside the icon whenever the toolbar
 * is wide enough (a container query, `labels="auto"`), and hides again when
 * it is not; it never wraps under the icon. `labels="always"` or "never"
 * fixes it. Outside a toolbar the label shows in the tooltip only.
 *
 *   <IconToolbar label="Message actions">
 *     <IconButton icon={Reply} label="Reply" shortcut="r" onClick={reply} />
 *     ...
 *   </IconToolbar>
 *
 * The toolbar fills the free space of its row (it is a size container, so it
 * cannot size itself from its buttons): put it in a flex or grid row.
 *
 * `shortcut` takes a registry binding (see KeyChips) and is shown, not
 * bound: register the key itself with useShortcuts. Other button props
 * (`disabled`, `aria-pressed`, `data-testid`, a ref) pass through. To open a
 * Menu or Popover from one, pass the IconButton as that component's trigger.
 */
import { Tooltip } from '@base-ui/react/tooltip';
import type { LucideIcon } from 'lucide-react';
import {
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithRef,
  type ReactElement,
  type ReactNode,
} from 'react';
import { KeyChips } from './key-chips';
import './icon-button.css';

interface IconButtonProps extends Omit<ComponentPropsWithRef<'button'>, 'children'> {
  icon: LucideIcon;
  label: string;
  shortcut?: string;
  tone?: 'default' | 'danger';
  /** Icon size in pixels (16px toolbar default). */
  size?: number;
  /** Lucide stroke width (defaults to 1.5, or 1.75 for 12–14px micro-icons). */
  strokeWidth?: number;
}

export function IconButton({
  icon: Icon,
  label,
  shortcut,
  tone = 'default',
  size = 16,
  strokeWidth,
  className,
  type = 'button',
  disabled,
  ref: forwardedRef,
  ...props
}: IconButtonProps) {
  const iconStroke = strokeWidth ?? (size <= 14 ? 1.75 : 1.5);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const [inTopLayer, setInTopLayer] = useState(false);

  const setTriggerNode = (node: HTMLButtonElement | null) => {
    triggerRef.current = node;
    if (typeof forwardedRef === 'function') forwardedRef(node);
    else if (forwardedRef) forwardedRef.current = node;
  };

  useLayoutEffect(() => {
    if (!portalEl || typeof portalEl.showPopover !== 'function') {
      setInTopLayer(false);
      return;
    }
    if (!triggerRef.current?.closest(':popover-open, dialog:modal')) {
      setInTopLayer(false);
      return;
    }
    portalEl.setAttribute('popover', 'manual');
    try {
      if (!portalEl.matches(':popover-open')) portalEl.showPopover();
    } catch {
      portalEl.removeAttribute('popover');
      setInTopLayer(false);
      return;
    }
    setInTopLayer(true);
    return () => {
      try {
        if (portalEl.matches(':popover-open')) portalEl.hidePopover();
      } catch {
        // Ignore if already disconnected.
      }
      portalEl.removeAttribute('popover');
      setInTopLayer(false);
    };
  }, [portalEl]);

  return (
    <Tooltip.Root>
      <Tooltip.Trigger
        ref={setTriggerNode}
        // The trigger's own `disabled` only turns the tooltip off, so the
        // button gets it directly.
        render={
          <button type={type} disabled={disabled} aria-label={props['aria-label'] ?? label} />
        }
        {...props}
        className={'ui-icon-button' + (className ? ' ' + className : '')}
        data-tone={tone}
        aria-label={props['aria-label'] ?? label}
      >
        <Icon size={size} strokeWidth={iconStroke} aria-hidden="true" />
        <span className="ui-icon-button-label" aria-hidden="true">
          {label}
        </span>
      </Tooltip.Trigger>
      <Tooltip.Portal ref={setPortalEl}>
        <Tooltip.Positioner
          sideOffset={6}
          positionMethod={inTopLayer ? 'fixed' : undefined}
          className="ui-tooltip-positioner"
        >
          <Tooltip.Popup className="ui-tooltip">
            <span>{label}</span>
            {shortcut && <KeyChips binding={shortcut} />}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

/** A row of IconButtons that shows their labels when it has room. */
export function IconToolbar({
  label,
  labels = 'auto',
  className,
  children,
}: {
  label: string;
  labels?: 'auto' | 'always' | 'never';
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={'ui-icon-toolbar' + (className ? ' ' + className : '')}
      data-labels={labels}
    >
      {children}
    </div>
  );
}

/** Shares one hover delay between neighbouring tooltips; mount once near the root. */
export const TooltipProvider = Tooltip.Provider;

/**
 * The same tooltip around any one focusable element, such as a link:
 *   <Tip label="Mail" shortcut="g m" side="right"><Link ... /></Tip>
 * `disabled` turns it off, for example while a visible label says the same.
 */
export function Tip({
  label,
  shortcut,
  side = 'top',
  disabled = false,
  children,
}: {
  label: string;
  shortcut?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  disabled?: boolean;
  children: ReactElement;
}) {
  return (
    <Tooltip.Root disabled={disabled}>
      <Tooltip.Trigger render={children} />
      <Tooltip.Portal>
        <Tooltip.Positioner
          side={side}
          sideOffset={side === 'top' || side === 'bottom' ? 6 : 8}
          className="ui-tooltip-positioner"
        >
          <Tooltip.Popup className="ui-tooltip">
            <span>{label}</span>
            {shortcut && <KeyChips binding={shortcut} />}
          </Tooltip.Popup>
        </Tooltip.Positioner>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}
