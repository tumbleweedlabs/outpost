import { SquarePen } from 'lucide-react';
import { openCompose } from './store';
import './compose.css';

export function ComposeButton() {
  return (
    <button type="button" className="primary-button compose-button" onClick={() => void openCompose()}>
      <SquarePen size={16} strokeWidth={1.5} aria-hidden="true" /> Compose
    </button>
  );
}
