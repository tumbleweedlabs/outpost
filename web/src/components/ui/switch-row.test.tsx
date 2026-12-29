import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SwitchRow } from './switch-row';

describe('SwitchRow ARIA semantics', () => {
  it('sets role="switch" with synchronized aria-checked and aria-describedby', () => {
    const onHtml = renderToStaticMarkup(
      <SwitchRow
        label="New mail notifications"
        description="Alert on incoming messages."
        note="Enabled in browser"
        checked
        onChange={() => {}}
      />,
    );
    expect(onHtml).toContain('role="switch"');
    expect(onHtml).toContain('aria-checked="true"');
    expect(onHtml).toContain('checked=""');
    expect(onHtml).toMatch(/aria-describedby="[^"]+-description [^"]+-note"/);

    const offHtml = renderToStaticMarkup(
      <SwitchRow
        label="New mail notifications"
        checked={false}
        onChange={() => {}}
      />,
    );
    expect(offHtml).toContain('role="switch"');
    expect(offHtml).toContain('aria-checked="false"');
    expect(offHtml).not.toMatch(/role="switch"[^>]*\schecked=""/);
  });
});
