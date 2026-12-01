export function MailSettings({ userID: _userID }: { userID: string }) {
  return (
    <section className="settings-group" aria-labelledby="mail-settings-title" data-testid="mail-settings">
      <h2 id="mail-settings-title">Mail</h2>
      <p className="muted">
        No Mail Accounts connected yet. Account setup, Sending Identities, and mail preferences will appear here.
      </p>
    </section>
  );
}
