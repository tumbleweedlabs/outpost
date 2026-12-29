import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { components } from '../api/schema';
import { MediaViewer } from './media-viewer';

type PreviewDetails = components['schemas']['PreviewDetails'];

function makePreview(overrides: Partial<PreviewDetails>): PreviewDetails {
  return {
    id: 'drv_1',
    name: 'clip.mp4',
    handler: 'video',
    ...overrides,
  } as PreviewDetails;
}

describe('MediaViewer accessibility', () => {
  it('includes caption tracks and accessible labels on audio and video previews', () => {
    const audioHtml = renderToStaticMarkup(
      <MediaViewer
        href="/api/v1/drive/items/drv_1/content"
        metadata={makePreview({ handler: 'audio', name: 'memo.mp3' })}
        fallback={<p>Fallback</p>}
      />,
    );
    expect(audioHtml).toContain('<audio aria-label="Audio player for memo.mp3"');
    expect(audioHtml).toContain('<track kind="captions"/>');

    const videoHtml = renderToStaticMarkup(
      <MediaViewer
        href="/api/v1/drive/items/drv_2/content"
        metadata={makePreview({ handler: 'video', name: 'demo.mp4' })}
        fallback={<p>Fallback</p>}
      />,
    );
    expect(videoHtml).toContain('<video aria-label="Video player for demo.mp4"');
    expect(videoHtml).toContain('<track kind="captions"/>');
  });
});
