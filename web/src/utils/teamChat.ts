import type { TimelineCheck } from './timelineFacts.js'

export type TeamChatSenderKind =
  | 'plan'
  | 'dev'
  | 'verify'
  | 'review'
  | 'tianwen'
  | 'land'
  | 'human'
  | 'system'

export interface TeamChatMessage {
  readonly id: string
  readonly senderKind: TeamChatSenderKind
  readonly senderName: string
  readonly stageTag: string
  readonly timeIso: string
  readonly text: string
  readonly isMe?: boolean
  readonly isLive?: boolean
  readonly tone?: 'neutral' | 'success' | 'warning' | 'danger'
  readonly checks?: readonly TimelineCheck[]
  readonly findings?: readonly string[]
  readonly detailText?: string | null
  readonly linkHref?: string | null
  readonly linkLabel?: string | null
  readonly jumpTaskId?: string | null
  readonly jumpLabel?: string | null
  readonly badge?: string | null
}
