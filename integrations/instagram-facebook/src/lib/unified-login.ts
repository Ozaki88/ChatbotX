/**
 * Freya fork: Meta's "Instagram API with Unified Login". The Instagram account
 * is authorized on its own, with no Facebook Page linked to it.
 *
 * It uses the same Meta app, host and permissions as the Facebook Page login,
 * but the login dialog takes a configuration id instead of scopes, and every
 * messaging edge lives on the Instagram account instead of the Page. Such an
 * account is stored with `pageId` equal to `igId`, so the Page-addressed calls
 * reach the account and no other marker is needed.
 *
 * https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login
 */
export const getUnifiedLoginConfigId = (): string | undefined =>
  process.env.FREYA_IG_LOGIN_CONFIG_ID || undefined

export const isUnifiedLogin = (metadata?: {
  igId?: string
  pageId?: string
}): boolean => Boolean(metadata?.igId && metadata.igId === metadata.pageId)
