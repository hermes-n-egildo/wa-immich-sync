/** What WhatsApp sends when someone renames a group. */
export const renameNotice = (from: string, subject: string) => ({
  tag: 'notification',
  attrs: { type: 'w:gp2', from },
  content: [{ tag: 'subject', attrs: { subject } }],
});
