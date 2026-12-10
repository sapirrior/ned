export const defaultAllowedDiscordHosts = new Set([
  "cdn.discordapp.com",
  "media.discordapp.net",
]);

export function validateDiscordAttachmentUrl(
  rawUrl: string,
  allowedHosts: ReadonlySet<string> = defaultAllowedDiscordHosts,
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Invalid attachment URL.");
  }

  if (parsed.protocol !== "https:") {
    throw new Error("Attachment URL must use HTTPS.");
  }
  if (!allowedHosts.has(parsed.hostname.toLowerCase())) {
    throw new Error(`Disallowed attachment host: ${parsed.hostname}`);
  }
  return parsed;
}

export function createDiscordAttachmentOpener(
  rawUrl: string,
  fetchFn: typeof fetch = fetch,
  allowedHosts: ReadonlySet<string> = defaultAllowedDiscordHosts,
): (signal: AbortSignal) => Promise<Response> {
  return async (signal: AbortSignal): Promise<Response> => {
    let currentUrl = validateDiscordAttachmentUrl(rawUrl, allowedHosts);
    const maxRedirects = 3;

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const response = await fetchFn(currentUrl.toString(), {
        redirect: "manual",
        signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(
            `Redirect response (${response.status}) missing Location.`,
          );
        }
        const resolved = new URL(location, currentUrl);
        currentUrl = validateDiscordAttachmentUrl(
          resolved.toString(),
          allowedHosts,
        );
        continue;
      }

      return response;
    }

    throw new Error("Too many redirects while downloading attachment.");
  };
}
