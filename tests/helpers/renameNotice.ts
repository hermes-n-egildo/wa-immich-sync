/** What WhatsApp sends when someone renames a group, at `t` in seconds. */
export const renameNotice = (from: string, subject: string, t = 2_000) => ({
  tag: 'notification',
  attrs: { type: 'w:gp2', from, t: String(t) },
  content: [{ tag: 'subject', attrs: { subject } }],
});
