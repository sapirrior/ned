import type { ChannelDescriptor } from "../ChannelFactory.ts";
import { type ApiConfig, resolveApiConfig } from "./ApiConfig.ts";

export type { ApiConfig };

export const apiChannelDescriptor: ChannelDescriptor<ApiConfig> = {
  id: "api",
  resolveConfig: (slice, env) => resolveApiConfig(slice, env),
  load: async () => await import("./ApiChannel.ts"),
};
