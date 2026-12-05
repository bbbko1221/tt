/**
 * Parse pump.fun profile stats (followers/following) from the profile page's
 * embedded `serverUser` payload.
 *
 * The `/users/<id>` API is 403 for non-partner clients, so the public profile
 * HTML is the source. The payload is double-escaped JSON; the helpers accept
 * both `"key":value` and `\"key\":value`.
 */

export interface ProfileStats {
  followers: number;
  following: number;
  username: string | null;
  xUsername: string | null;
  userId: string | null;
  wallet: string | null;
}

function numeric(block: string, key: string): number | null {
  const re = new RegExp(`"${key}"\\s*:\\s*"?(-?[\\d.]+|null)`, "i");
  const m = block.match(re);
  if (!m) return null;
  return m[1] === "null" ? null : Number(m[1]);
}

function text(block: string, key: string): string | null {
  const re = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`, "i");
  const m = block.match(re);
  return m ? m[1] : null;
}

export function parseProfileStats(html: string): ProfileStats | null {
  const idx = html.indexOf("serverUser");
  // Normalize escaped payloads: \"key\":\"value\" -> "key":"value".
  const block = (idx >= 0 ? html.slice(idx, idx + 2500) : html).replace(
    /\\"/g,
    '"',
  );
  const followers = numeric(block, "followers");
  if (followers == null) return null;
  return {
    followers,
    following: numeric(block, "following") ?? 0,
    username: text(block, "username"),
    xUsername: text(block, "x_username") ?? text(block, "xUsername"),
    userId: text(block, "userId"),
    wallet: text(block, "address"),
  };
}