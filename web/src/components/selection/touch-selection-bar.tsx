/**
 * Selection count status paired with a visible "Done" action while in touch
 * multi-select mode ("N selected · Done").
 */
export function SelectionCount({
  count,
  touchMode = false,
  onDone,
  className,
}: {
  count: number;
  touchMode?: boolean;
  onDone?: () => void;
  className?: string;
}) {
  return (
    <span className="selection-count-group">
      <span
        role="status"
        className={'pillar-bar-selection-count' + (className ? ' ' + className : '')}
      >
        {count} selected
      </span>
      {touchMode && onDone && (
        <>
          <span className="selection-bar-sep" aria-hidden="true">
            ·
          </span>
          <button type="button" className="selection-done-button" onClick={onDone}>
            Done
          </button>
        </>
      )}
    </span>
  );
}
