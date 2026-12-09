export interface OutpostMarkProps {
  /** Rendered width and height in CSS pixels. */
  size?: number;
  className?: string;
}

export interface BoxedMarkPalette {
  bg: string;
  border: string;
  ink: string;
  accent: string;
}

/**
 * Outpost's fire-lookout tower mark (bare, no surrounding box).
 * The tower inherits `currentColor` (`--text-primary` in `.brand-mark`) while
 * the square inside the lookout hut tracks the active theme's `--accent`.
 */
export function OutpostMark({ size = 24, className }: OutpostMarkProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={className}
      aria-hidden="true"
      focusable="false"
      data-testid="outpost-mark"
    >
      {/* Roof finial */}
      <rect x="15.15" y="1.5" width="1.7" height="1.9" fill="currentColor" />
      {/* Roof */}
      <path d="M16 2.9L7.2 6.8V8.2H24.8V6.8L16 2.9Z" fill="currentColor" />
      {/* Lookout cabin posts */}
      <rect x="9" y="8" width="2" height="5.4" fill="currentColor" />
      <rect x="21" y="8" width="2" height="5.4" fill="currentColor" />
      {/* Theme-aware accent square inside the hut */}
      <rect
        x="13.9"
        y="9.6"
        width="4.2"
        height="3.9"
        rx="0.3"
        fill="var(--accent)"
        data-part="beacon"
      />
      {/* Observation deck / catwalk */}
      <rect x="7" y="13.3" width="18" height="2.6" fill="currentColor" />
      {/* Splayed outer legs */}
      <path d="M10.2 15.9H12.4L8.7 30.5H6.4L10.2 15.9Z" fill="currentColor" />
      <path d="M19.6 15.9H21.8L25.6 30.5H23.3L19.6 15.9Z" fill="currentColor" />
      {/* Upper and lower X cross-bracing */}
      <path
        d="M11.2 16.5L22.4 22.8M20.8 16.5L9.6 22.8M9.6 22.8L24 29.2M22.4 22.8L8 29.2"
        stroke="currentColor"
        strokeWidth="1"
        strokeLinecap="butt"
      />
    </svg>
  );
}

/**
 * Builds a standalone boxed SVG for favicons and icon tiles using concrete
 * color strings (since external `<link rel="icon">` SVGs cannot read page CSS
 * custom properties).
 */
export function buildBoxedOutpostSVG({ bg, border, ink, accent }: BoxedMarkPalette): string {
  return [
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none">',
    `<rect x="0.75" y="0.75" width="30.5" height="30.5" rx="7" fill="${bg}" stroke="${border}" stroke-width="1.5"/>`,
    '<g transform="translate(3.52 3.2) scale(0.78)">',
    `<rect x="15.15" y="1.5" width="1.7" height="1.9" fill="${ink}"/>`,
    `<path d="M16 2.9L7.2 6.8V8.2H24.8V6.8L16 2.9Z" fill="${ink}"/>`,
    `<rect x="9" y="8" width="2" height="5.4" fill="${ink}"/>`,
    `<rect x="21" y="8" width="2" height="5.4" fill="${ink}"/>`,
    `<rect x="13.9" y="9.6" width="4.2" height="3.9" rx="0.3" fill="${accent}"/>`,
    `<rect x="7" y="13.3" width="18" height="2.6" fill="${ink}"/>`,
    `<path d="M10.2 15.9H12.4L8.7 30.5H6.4L10.2 15.9Z" fill="${ink}"/>`,
    `<path d="M19.6 15.9H21.8L25.6 30.5H23.3L19.6 15.9Z" fill="${ink}"/>`,
    `<path d="M11.2 16.5L22.4 22.8M20.8 16.5L9.6 22.8M9.6 22.8L24 29.2M22.4 22.8L8 29.2" stroke="${ink}" stroke-width="1" stroke-linecap="butt"/>`,
    '</g>',
    '</svg>',
  ].join('');
}
