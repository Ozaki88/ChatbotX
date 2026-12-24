import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  store: new Map<string, unknown>(),
  findByWorkspaceId: vi.fn(),
  listInstagramMedia: vi.fn(),
  listMediaComments: vi.fn(),
  listDirectMedia: vi.fn(),
  listDirectComments: vi.fn(),
  add: vi.fn(async () => undefined),
  info: vi.fn(),
  warn: vi.fn(),
}))

vi.mock("@chatbotx.io/business", () => ({
  instagramIntegrationService: { findByWorkspaceId: mocks.findByWorkspaceId },
}))
vi.mock("@chatbotx.io/integration-instagram-facebook/apis/comment", () => ({
  listMediaComments: mocks.listMediaComments,
}))
vi.mock("@chatbotx.io/integration-instagram-facebook/apis/post", () => ({
  listInstagramMedia: mocks.listInstagramMedia,
}))
vi.mock("@chatbotx.io/integration-instagram/apis/comment", () => ({
  listMediaComments: mocks.listDirectComments,
}))
vi.mock("@chatbotx.io/integration-instagram/apis/post", () => ({
  listInstagramMedia: mocks.listDirectMedia,
}))
vi.mock("@chatbotx.io/redis", () => ({
  distributedStore: {
    get: vi.fn(async (key: string) => mocks.store.get(key) ?? null),
    put: vi.fn((key: string, value: unknown) => {
      mocks.store.set(key, value)
      return Promise.resolve()
    }),
    exists: vi.fn(async (key: string) => mocks.store.has(key)),
  },
}))
vi.mock("@chatbotx.io/worker-config", () => ({
  IntegrationJobAction: { incomingComment: "incomingComment" },
  integrationQueue: { add: mocks.add },
}))
vi.mock("../src/lib/logger", () => ({
  logger: { info: mocks.info, warn: mocks.warn },
}))

const { pollInstagramComments } = await import(
  "../src/schedule/handlers/poll-instagram-comments"
)

const NOW = new Date("2026-12-24T04:00:00Z")
const MINUTE = 60_000

const graphTime = (minutesAgo: number) =>
  new Date(NOW.getTime() - minutesAgo * MINUTE)
    .toISOString()
    .replace(".000Z", "+0000")

const comment = (id: string, minutesAgo: number, fromId = `user-${id}`) => ({
  id,
  text: "Yes",
  timestamp: graphTime(minutesAgo),
  from: { id: fromId, username: `name-${id}` },
})

const page = (comments: unknown[], nextCursor?: string) => ({
  comments,
  nextCursor,
})

const startedMinutesAgo = (minutes: number) =>
  mocks.store.set(
    "freya:ig-comment-poll:started:ig-1",
    NOW.getTime() - minutes * MINUTE,
  )

const queuedIds = () =>
  mocks.add.mock.calls.map(
    (call) =>
      (
        call as unknown as [
          string,
          { data: { commentData: { commentId: string } } },
        ]
      )[1].data.commentData.commentId,
  )

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
  mocks.store.clear()
  vi.stubEnv("FREYA_IG_COMMENT_POLL", "live")
  vi.stubEnv("FREYA_IG_COMMENT_POLL_WORKSPACE_ID", "ws-1")
  mocks.findByWorkspaceId.mockResolvedValue([
    { igId: "ig-1", type: "facebook", auth: {} },
  ])
  mocks.listInstagramMedia.mockResolvedValue([{ id: "post-1" }])
  mocks.listMediaComments.mockResolvedValue(page([comment("c1", 2)]))
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe("pollInstagramComments", () => {
  test("does nothing when switched off", async () => {
    vi.stubEnv("FREYA_IG_COMMENT_POLL", "off")
    await pollInstagramComments()
    expect(mocks.findByWorkspaceId).not.toHaveBeenCalled()
  })

  test("read mode reads but queues and stores nothing", async () => {
    vi.stubEnv("FREYA_IG_COMMENT_POLL", "read")
    await pollInstagramComments()
    expect(mocks.add).not.toHaveBeenCalled()
    expect(mocks.store.size).toBe(0)
    expect(mocks.info).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "read", recentComments: 1, queued: 0 }),
      expect.any(String),
    )
  })

  test("the first live run only marks the start", async () => {
    await pollInstagramComments()
    expect(mocks.add).not.toHaveBeenCalled()
    expect(mocks.store.get("freya:ig-comment-poll:started:ig-1")).toBe(
      NOW.getTime(),
    )
  })

  test("queues a new comment shaped like the webhook, once", async () => {
    startedMinutesAgo(10)
    await pollInstagramComments()
    await pollInstagramComments()
    expect(mocks.add).toHaveBeenCalledTimes(1)
    expect(mocks.add).toHaveBeenCalledWith("incomingComment", {
      type: "incomingComment",
      data: {
        integrationType: "instagramFacebook",
        integrationIdentifier: "ig-1",
        commentData: {
          commentId: "c1",
          postId: "post-1",
          parentId: undefined,
          fromId: "user-c1",
          fromName: "name-c1",
          fromUsername: "name-c1",
          message: "Yes",
          createdTime: (NOW.getTime() - 2 * MINUTE) / 1000,
        },
      },
    })
  })

  test("a direct Instagram login is read and queued as its own type", async () => {
    startedMinutesAgo(10)
    mocks.findByWorkspaceId.mockResolvedValue([
      { igId: "ig-1", type: "instagram", auth: {} },
    ])
    mocks.listDirectMedia.mockResolvedValue([{ id: "post-1" }])
    mocks.listDirectComments.mockResolvedValue(page([comment("c1", 2)]))
    await pollInstagramComments()
    expect(mocks.listInstagramMedia).not.toHaveBeenCalled()
    expect(mocks.listMediaComments).not.toHaveBeenCalled()
    expect(mocks.add).toHaveBeenCalledWith(
      "incomingComment",
      expect.objectContaining({
        data: expect.objectContaining({ integrationType: "instagram" }),
      }),
    )
  })

  test("skips older, own and author-less comments", async () => {
    startedMinutesAgo(10)
    mocks.listMediaComments.mockResolvedValue(
      page([
        comment("own", 1, "ig-1"),
        { ...comment("hidden", 2), from: undefined },
        comment("new", 3),
        comment("before-start", 11),
      ]),
    )
    await pollInstagramComments()
    expect(queuedIds()).toEqual(["new"])
  })

  test("reads the next page only while comments are recent", async () => {
    startedMinutesAgo(10)
    mocks.listMediaComments
      .mockResolvedValueOnce(page([comment("a", 1)], "next"))
      .mockResolvedValueOnce(page([comment("b", 2), comment("c", 60)], "more"))
    await pollInstagramComments()
    expect(mocks.listMediaComments).toHaveBeenCalledTimes(2)
    expect(queuedIds()).toEqual(["b", "a"])
  })

  test("queues at most 20 per run and the rest on the next", async () => {
    startedMinutesAgo(60)
    mocks.listMediaComments.mockResolvedValue(
      page(Array.from({ length: 25 }, (_, i) => comment(`c${i}`, i + 1))),
    )
    await pollInstagramComments()
    expect(mocks.add).toHaveBeenCalledTimes(20)
    await pollInstagramComments()
    expect(new Set(queuedIds()).size).toBe(25)
    expect(mocks.add).toHaveBeenCalledTimes(25)
  })

  test("one unreadable post does not stop the others", async () => {
    startedMinutesAgo(10)
    mocks.listInstagramMedia.mockResolvedValue([
      { id: "bad" },
      { id: "post-1" },
    ])
    mocks.listMediaComments
      .mockRejectedValueOnce(new Error("no access"))
      .mockResolvedValueOnce(page([comment("c1", 1)]))
    await pollInstagramComments()
    expect(queuedIds()).toEqual(["c1"])
  })
})
