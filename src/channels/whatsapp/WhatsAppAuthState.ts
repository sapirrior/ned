import { chmod, mkdir, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import {
  type AuthenticationCreds,
  type AuthenticationState,
  BufferJSON,
  initAuthCreds,
  proto,
  type SignalDataSet,
  type SignalDataTypeMap,
} from "@whiskeysockets/baileys";

interface StoredAuthPayload {
  creds: AuthenticationCreds;
  keys: Record<string, Record<string, unknown>>;
}

async function writeFileAtomically(
  filePath: string,
  payload: StoredAuthPayload,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});

  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  const serialized = JSON.stringify(payload, BufferJSON.replacer);
  try {
    await Bun.write(tempPath, serialized);
    await chmod(tempPath, 0o600).catch(() => {});
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Single-file JSON auth state for Baileys stored at `<NED_HOME>/.whatsapp_auth`
 * with `0600` permissions and serialized atomic writes.
 */
export async function createSingleFileWhatsAppAuthState(
  filePath: string,
): Promise<{
  readonly state: AuthenticationState;
  readonly saveCreds: () => Promise<void>;
}> {
  let stored: StoredAuthPayload;
  const file = Bun.file(filePath);
  if (await file.exists()) {
    const raw = await file.text();
    try {
      const parsed = JSON.parse(raw, BufferJSON.reviver) as StoredAuthPayload;
      stored = {
        creds: parsed.creds ?? initAuthCreds(),
        keys: parsed.keys && typeof parsed.keys === "object" ? parsed.keys : {},
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Malformed WhatsApp auth file at "${filePath}" (${msg}). Remove it to re-pair.`,
      );
    }
    await chmod(filePath, 0o600).catch(() => {});
  } else {
    stored = {
      creds: initAuthCreds(),
      keys: {},
    };
  }

  let writeQueue: Promise<void> = Promise.resolve();
  const persist = async (): Promise<void> => {
    const nextRun = writeQueue.then(async () => {
      await writeFileAtomically(filePath, stored);
    });
    writeQueue = nextRun.catch(() => {});
    await nextRun;
  };

  const state: AuthenticationState = {
    creds: stored.creds,
    keys: {
      get: <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
        const bucket = stored.keys[type] ?? {};
        const result: { [id: string]: SignalDataTypeMap[T] } = {};
        for (const id of ids) {
          let value = bucket[id];
          if (type === "app-state-sync-key" && value) {
            value = proto.Message.AppStateSyncKeyData.fromObject(
              value as Record<string, unknown>,
            );
          }
          if (value !== undefined) {
            result[id] = value as SignalDataTypeMap[T];
          }
        }
        return result;
      },
      set: async (data: SignalDataSet) => {
        for (const category of Object.keys(data) as Array<
          keyof SignalDataTypeMap
        >) {
          const entries = data[category];
          if (!entries) continue;
          const bucket = stored.keys[category] ?? {};
          stored.keys[category] = bucket;
          for (const [id, value] of Object.entries(entries)) {
            if (value === null || value === undefined) {
              delete bucket[id];
            } else {
              bucket[id] = value;
            }
          }
        }
        await persist();
      },
    },
  };

  return {
    state,
    saveCreds: persist,
  };
}
