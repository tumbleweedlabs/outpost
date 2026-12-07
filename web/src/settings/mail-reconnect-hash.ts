/** The address fragment that opens one account's Reconnect form from Mail. */
export function reconnectHash(accountID: string) {
  return `reconnect-${accountID}`;
}
