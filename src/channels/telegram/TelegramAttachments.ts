export type TelegramFetch = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

const telegramApiBase = "https://api.telegram.org";

interface TelegramGetFileResponse {
  readonly ok: boolean;
  readonly result?: {
    readonly file_id: string;
    readonly file_path?: string;
    readonly file_size?: number;
  };
  readonly description?: string;
}

export function validateTelegramFilePath(filePath: string): string {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error("Telegram getFile returned an empty file_path.");
  }
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    trimmed.includes("..") ||
    trimmed.includes("\u0000")
  ) {
    throw new Error(`Unsafe Telegram file_path "${trimmed}".`);
  }
  return trimmed;
}

export function createTelegramAttachmentOpener(options: {
  readonly botToken: string;
  readonly fileId: string;
  readonly fetchFn?: TelegramFetch;
}): (signal: AbortSignal) => Promise<Response> {
  const fetchImpl = options.fetchFn ?? fetch;
  const token = options.botToken.trim();
  const fileId = options.fileId.trim();

  return async (signal: AbortSignal): Promise<Response> => {
    if (!token || !fileId) {
      throw new Error("Missing Telegram botToken or fileId for attachment.");
    }

    const metaUrl = `${telegramApiBase}/bot${encodeURIComponent(token)}/getFile?file_id=${encodeURIComponent(fileId)}`;
    const metaRes = await fetchImpl(metaUrl, {
      method: "GET",
      signal,
      redirect: "error",
    });

    if (!metaRes.ok) {
      throw new Error(
        `Telegram getFile failed with HTTP ${metaRes.status} ${metaRes.statusText}`,
      );
    }

    const meta = (await metaRes.json()) as TelegramGetFileResponse;
    if (!meta.ok || !meta.result?.file_path) {
      throw new Error(
        `Telegram getFile error: ${meta.description ?? "missing file_path"}`,
      );
    }

    const safePath = validateTelegramFilePath(meta.result.file_path);
    const encodedPath = safePath
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    const downloadUrl = `${telegramApiBase}/file/bot${encodeURIComponent(token)}/${encodedPath}`;

    return await fetchImpl(downloadUrl, {
      method: "GET",
      signal,
      redirect: "error",
    });
  };
}
