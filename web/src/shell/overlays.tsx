import { useRef, useState } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { ArrowUpRight, Command, Search } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { Dialog } from '../components/ui/dialog';
import { shortcutLabel, type ShortcutDefinition } from '../shortcuts/registry';

export interface PaletteEntry {
  id: string;
  label: string;
  kind: 'command' | 'navigation';
  icon: LucideIcon;
  binding?: string;
  run: () => void;
}

export function CommandPalette({ entries, close }: { entries: PaletteEntry[]; close: () => void }) {
  const [search, setSearch] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const term = search.trimStart();
  const commandsOnly = term.startsWith('>');
  const query = (commandsOnly ? term.slice(1) : term).trim().toLowerCase();
  const visible = entries.filter(({ label, kind }) =>
    (!commandsOnly || kind === 'command') && label.toLowerCase().includes(query));

  return (
    <Dialog title="Search and commands" testID="command-palette" close={close} initialFocus={input}>
      <Combobox.Root items={visible} filter={null} inline open autoHighlight
        inputValue={search} onInputValueChange={setSearch}
        itemToStringLabel={(entry: PaletteEntry) => entry.label}
        onValueChange={(entry: PaletteEntry | null) => {
          if (!entry) return;
          close();
          entry.run();
        }}>
        <div className="palette-field">
          <Search size={18} aria-hidden="true" />
          <Combobox.Input ref={input} aria-label="Search navigation and commands" data-testid="command-input"
            placeholder="Search or type > for commands" />
        </div>
        <Combobox.Empty className="palette-empty">No matches</Combobox.Empty>
        <Combobox.List className="palette-results">
          {(entry: PaletteEntry) => {
            const Icon = entry.icon;
            const Kind = entry.kind === 'command' ? Command : ArrowUpRight;
            return <Combobox.Item key={entry.id} value={entry} className="palette-item">
              <Icon size={17} aria-hidden="true" />
              <span>{entry.label}</span>
              {entry.binding ? <kbd>{shortcutLabel(entry.binding)}</kbd> : <Kind size={14} aria-hidden="true" />}
            </Combobox.Item>;
          }}
        </Combobox.List>
      </Combobox.Root>
    </Dialog>
  );
}

export function ShortcutGuide({ close, shortcuts }: { close: () => void; shortcuts: readonly ShortcutDefinition[] }) {
  const groups = ['Global', 'Shell', 'Navigation', 'Drive'] as const;
  return (
    <Dialog title="Keyboard shortcuts" testID="shortcut-guide" close={close}>
      <div className="shortcut-groups">
        {groups.map((scope) => (
          <section key={scope}>
            <h3>{scope}</h3>
            <dl>
              {shortcuts.filter((entry) => entry.scope === scope).map((entry) => (
                <div className="shortcut-row" key={entry.id}>
                  <dt>{entry.label}</dt>
                  <dd><kbd>{shortcutLabel(entry.binding)}</kbd></dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
