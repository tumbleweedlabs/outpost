import { Fragment, useId } from 'react';
import { Video } from 'lucide-react';
import { displayLinkText, linkHost, safeHttpURL, splitTextLinks } from './links';
import './event-links.css';

/** Renders free text with every http(s) URL turned into a safe external link and all other text left plain. */
export function LinkedText({ text }: { text: string }) {
  const segments = splitTextLinks(text);
  return (
    <>
      {segments.map((segment, index) =>
        segment.kind === 'link' ? (
          <a
            key={index}
            className="calendar-inline-link"
            href={segment.href}
            target="_blank"
            rel="noopener noreferrer"
          >
            {displayLinkText(segment.text, segment.href)}
          </a>
        ) : (
          <Fragment key={index}>{segment.text}</Fragment>
        ),
      )}
    </>
  );
}

/** Renders an event's URL field as a safe external link when http(s), or as plain text otherwise. */
export function EventUrlText({ value }: { value: string }) {
  const href = safeHttpURL(value);
  if (!href) return <>{value}</>;
  return (
    <a className="calendar-inline-link" href={href} target="_blank" rel="noopener noreferrer">
      {displayLinkText(value, href)}
    </a>
  );
}

/** Prominent one-click external link for a recognized meeting or conference URL, paired with its ASCII host. */
export function JoinMeetingButton({ href }: { href: string }) {
  const hostID = useId();
  const safe = safeHttpURL(href);
  if (!safe) return null;
  const host = linkHost(safe);
  return (
    <span className="calendar-join-row">
      <a
        className="primary-button calendar-join-button"
        href={safe}
        target="_blank"
        rel="noopener noreferrer"
        aria-describedby={host ? hostID : undefined}
      >
        <Video size={16} strokeWidth={1.5} aria-hidden="true" />
        Join meeting
      </a>
      {host && (
        <span id={hostID} className="calendar-join-host">
          {host}
        </span>
      )}
    </span>
  );
}
