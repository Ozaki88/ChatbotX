import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }))

vi.mock("../src/lib/http-client", () => ({
  instagramGraphClient: { get: mocks.get, post: mocks.post },
}))

const { exchangeCodeForToken, generateAuthUrl, getUserInstagramAccounts } =
  await import("../src/apis/auth")
const { sendPrivateReplyMessage } = await import("../src/apis/comment")
const { sendMessage } = await import("../src/apis/message")
const { subscribePageToInstagramWebhook } = await import("../src/apis/page")

const authFor = (pageId: string) =>
  ({
    version: "v26.0",
    tokens: { accessToken: "token" },
    metadata: { igId: "ig-1", igName: "Freya", pageId, version: "v26.0" },
  }) as unknown as Parameters<typeof sendMessage>[0]

const payload = {
  recipient: { id: "person" },
  message: { text: "hi" },
} as unknown as Parameters<typeof sendMessage>[1]

beforeEach(() => {
  vi.clearAllMocks()
  mocks.post.mockResolvedValue({ success: true })
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe("Unified Login", () => {
  beforeEach(() => {
    vi.stubEnv("FREYA_IG_LOGIN_CONFIG_ID", "config-1")
  })

  test("the dialog carries the configuration instead of scopes", () => {
    const { searchParams } = new URL(
      generateAuthUrl({ clientId: "app", redirectUrl: "https://a.test/cb" }),
    )
    expect(searchParams.get("config_id")).toBe("config-1")
    expect(searchParams.get("override_default_response_type")).toBe("true")
    expect(searchParams.has("scope")).toBe(false)
  })

  test("the code's token is kept as it is", async () => {
    mocks.get.mockResolvedValue({ access_token: "system-token" })
    await expect(
      exchangeCodeForToken(
        { clientId: "app", clientSecret: "secret" },
        "code",
        "https://a.test/cb",
      ),
    ).resolves.toBe("system-token")
    expect(mocks.get).toHaveBeenCalledTimes(1)
  })

  test("accounts come from the grant and stand in for their own page", async () => {
    mocks.get.mockResolvedValue({ data: [{ id: "ig-1", username: "freya" }] })
    await expect(getUserInstagramAccounts("token", "v26.0")).resolves.toEqual([
      {
        id: "ig-1",
        name: "freya",
        username: "freya",
        pageId: "ig-1",
        pageAccessToken: "token",
      },
    ])
    expect(mocks.get.mock.calls[0]?.[0]).toBe(
      "v26.0/me/assigned_instagram_accounts",
    )
  })

  test("subscribes to the account's own webhook fields", async () => {
    await subscribePageToInstagramWebhook({
      pageId: "ig-1",
      accessToken: "token",
    })
    expect(mocks.post.mock.calls[0]?.[1].json.subscribed_fields).toBe(
      "messages,messaging_postbacks,messaging_seen",
    )
  })
})

describe("sending", () => {
  test("goes through the Instagram account when no Page is linked", async () => {
    await sendMessage(authFor("ig-1"), payload)
    await sendPrivateReplyMessage(authFor("ig-1"), "comment-1", { text: "hi" })
    expect(mocks.post.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      "v26.0/ig-1/messages",
      "v26.0/ig-1/messages",
    ])
  })

  test("a Page connection is addressed as before", async () => {
    await sendMessage(authFor("page-1"), payload)
    await sendPrivateReplyMessage(authFor("page-1"), "comment-1", {
      text: "hi",
    })
    expect(mocks.post.mock.calls.map(([endpoint]) => endpoint)).toEqual([
      "v26.0/me/messages",
      "v26.0/page-1/messages",
    ])
  })
})
