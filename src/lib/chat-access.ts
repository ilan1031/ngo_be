// Who may read and post in a chat channel. The browser keeps the same rule in lib/chat-access.ts.
export interface ChannelData {
  isPrivate?: unknown;
  isProjectCommunity?: unknown;
  projectId?: unknown;
  requiredRole?: unknown;
  allowedUserIds?: unknown;
  createdById?: unknown;
}

export interface ProjectMembers {
  members?: unknown;
}

export const isRestricted = (c: ChannelData) => !!(c.isPrivate || c.isProjectCommunity || c.projectId);

export const memberIds = (c: ChannelData): string[] => (Array.isArray(c.allowedUserIds) ? c.allowedUserIds.filter((x): x is string => typeof x === 'string') : []);

/** Open channels are for the whole organization; the rest for members, plus whoever moderates chat. */
export function canSeeChannel(user: { id: string; role: string }, channel: ChannelData, moderator: boolean, project?: ProjectMembers): boolean {
  if (moderator || !isRestricted(channel)) return true;
  if (memberIds(channel).includes(user.id) || channel.createdById === user.id) return true;
  if (channel.requiredRole && channel.requiredRole === user.role) return true;
  return Array.isArray(project?.members) && project.members.some((m) => (m as { userId?: unknown })?.userId === user.id);
}
