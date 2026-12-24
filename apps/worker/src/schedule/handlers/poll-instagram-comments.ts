import { instagramIntegrationService } from "@chatbotx.io/business"
import { listMediaComments as listDirectComments } from "@chatbotx.io/integration-instagram/apis/comment"
import { listInstagramMedia as listDirectMedia } from "@chatbotx.io/integration-instagram/apis/post"
import type { InstagramAuthValue as DirectAuthValue } from "@chatbotx.io/integration-instagram/schema"
import type { InstagramAuthValue as PageAuthValue } from "@chatbotx.io/integration-instagram-facebook"
import { listMediaComments as listPageComments } from "@chatbotx.io/integration-instagram-facebook/apis/comment"
import { listInstagramMedia as listPageMedia } from "@chatbotx.io/integration-instagram-facebook/apis/post"
import { distributedStore } from "@chatbotx.io/redis"
import {
  IntegrationJobAction,
  integrationQueue,
} from "@chatbotx.io/worker-config"
import { logger } from "../../lib/logger"

/**
 * Freya fork: Meta stopped delivering Instagram `comments` webhooks, so this
 * cron reads new comments from the API and queues each one exactly like the
 * webhook would. The automations, delays and dedup downstream are unchanged.
 *
 * `FREYA_IG_COMMENT_POLL`:
 * - unset / `off`: does nothing.
 * - `read`: reads and logs counts only. Queues nothing, stores nothing.
 * - `live`: queues comments written after the first live run. Older comments
 *   are never answered, so switching it on cannot replay a backlog.
 */
const MAX_POSTS = 25
const MAX_PAGES_PER_POST = 4
/** Bounds one run, so a viral hour is answered over several runs. */
const MAX_COMMENTS_PER_RUN = 20
/** How far back a live run looks, to catch up after a short outage. */
const LOOKBACK_MS = 6 * 60 * 60 * 1000
/** Far longer than the lookback, so a queued comment is never queued again. */
const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60
const GRAPH_TIME_OFFSET = /([+-]\d{2})(\d{2})$/

const startedAtKey = (igId: string) => `freya:ig-comment-poll:started:${igId}`
const seenKey = (commentId: string) => `freya:ig-comment-poll:seen:${commentId}`

/** Graph renders `2025-10-17T01:37:25+0000`; the offset needs a colon. */
const parseGraphTime = (value: string): number =>
  new Date(value.replace(GRAPH_TIME_OFFSET, "$1:$2")).getTime()

type CommentPage = {
  comments: {
    id: string
    text?: string
    timestamp: string
    username?: string
    from?: { id: string; username?: string }
    parent_id?: string
  }[]
  nextCursor?: string
}

/** The same two reads for either login: Instagram's own, or a linked Page. */
type AccountReader = {
  integrationType: "instagram" | "instagramFacebook"
  listMedia: () => Promise<{ id: string }[]>
  listComments: (mediaId: string, after?: string) => Promise<CommentPage>
}

const createReader = (integration: {
  type: "instagram" | "facebook"
  auth: unknown
}): AccountReader => {
  if (integration.type === "facebook") {
    const auth = integration.auth as PageAuthValue
    return {
      integrationType: "instagramFacebook",
      listMedia: () => listPageMedia({ auth }),
      listComments: (mediaId, after) =>
        listPageComments({ auth, mediaId, after }),
    }
  }
  const auth = integration.auth as DirectAuthValue
  return {
    integrationType: "instagram",
    listMedia: () => listDirectMedia({ auth }),
    listComments: (mediaId, after) =>
      listDirectComments({ auth, mediaId, after }),
  }
}

type FoundComment = {
  id: string
  postId: string
  parentId?: string
  fromId: string
  username?: string
  text?: string
  createdAt: number
}

export async function pollInstagramComments(): Promise<void> {
  const mode = process.env.FREYA_IG_COMMENT_POLL
  const workspaceId = process.env.FREYA_IG_COMMENT_POLL_WORKSPACE_ID
  if (!(workspaceId && (mode === "read" || mode === "live"))) {
    return
  }

  const integrations =
    await instagramIntegrationService.findByWorkspaceId(workspaceId)
  for (const integration of integrations) {
    try {
      await pollAccount({
        reader: createReader(integration),
        igId: integration.igId,
        live: mode === "live",
      })
    } catch (err) {
      logger.warn({ err, igId: integration.igId }, "[ig-comment-poll] failed")
    }
  }
}

async function pollAccount(props: {
  reader: AccountReader
  igId: string
  live: boolean
}): Promise<void> {
  const { reader, igId, live } = props
  const now = Date.now()
  let since = now - LOOKBACK_MS

  if (live) {
    const startedAt = await distributedStore.get<number>(startedAtKey(igId))
    if (!startedAt) {
      await distributedStore.put(startedAtKey(igId), now)
      logger.info({ igId }, "[ig-comment-poll] live from now on")
      return
    }
    since = Math.max(since, startedAt)
  }

  const media = (await reader.listMedia()).slice(0, MAX_POSTS)
  const found: FoundComment[] = []
  let withoutAuthor = 0
  let failedPosts = 0
  for (const { id: postId } of media) {
    try {
      const result = await readNewComments({ reader, postId, since })
      found.push(...result.comments)
      withoutAuthor += result.withoutAuthor
    } catch (err) {
      failedPosts++
      logger.warn({ err, postId }, "[ig-comment-poll] reading a post failed")
    }
  }

  const candidates = found
    .filter((comment) => comment.fromId !== igId)
    .sort((left, right) => left.createdAt - right.createdAt)

  let queued = 0
  if (live) {
    for (const comment of candidates) {
      if (queued >= MAX_COMMENTS_PER_RUN) {
        break
      }
      if (await distributedStore.exists(seenKey(comment.id))) {
        continue
      }
      // Marked first: a lost comment is better than a second DM.
      await distributedStore.put(seenKey(comment.id), 1, SEEN_TTL_SECONDS)
      await integrationQueue.add(IntegrationJobAction.incomingComment, {
        type: IntegrationJobAction.incomingComment,
        data: {
          integrationType: reader.integrationType,
          integrationIdentifier: igId,
          commentData: {
            commentId: comment.id,
            postId: comment.postId,
            parentId: comment.parentId,
            fromId: comment.fromId,
            fromName: comment.username ?? comment.fromId,
            fromUsername: comment.username,
            message: comment.text,
            createdTime: Math.floor(comment.createdAt / 1000),
          },
        },
      })
      queued++
    }
  }

  logger.info(
    {
      igId,
      login: reader.integrationType,
      mode: live ? "live" : "read",
      posts: media.length,
      failedPosts,
      recentComments: candidates.length,
      withoutAuthor,
      queued,
    },
    "[ig-comment-poll] run finished",
  )
}

/**
 * Top-level comments newer than `since`. Meta documents this list as newest
 * first, so the walk stops at the first page that reaches older comments.
 */
async function readNewComments(props: {
  reader: AccountReader
  postId: string
  since: number
}): Promise<{ comments: FoundComment[]; withoutAuthor: number }> {
  const { reader, postId, since } = props
  const comments: FoundComment[] = []
  let withoutAuthor = 0
  let after: string | undefined
  for (let page = 0; page < MAX_PAGES_PER_POST; page++) {
    const result = await reader.listComments(postId, after)
    const recent = result.comments.filter(
      (comment) => parseGraphTime(comment.timestamp) >= since,
    )
    for (const comment of recent) {
      const fromId = comment.from?.id
      if (!fromId) {
        withoutAuthor++
        continue
      }
      comments.push({
        id: comment.id,
        postId,
        parentId: comment.parent_id,
        fromId,
        username: comment.from?.username ?? comment.username,
        text: comment.text,
        createdAt: parseGraphTime(comment.timestamp),
      })
    }
    // Every comment on the page was recent, so the next page may hold more.
    if (
      !result.nextCursor ||
      recent.length < result.comments.length ||
      recent.length === 0
    ) {
      break
    }
    after = result.nextCursor
  }
  return { comments, withoutAuthor }
}
