declare module "@earendil-works/pi-ai" {
  export type Api = string;
  export interface Model<TApi extends Api = Api> {
    id: string; name?: string; provider: string; api: TApi; baseUrl: string;
  }
  export interface Provider<TApi extends Api = Api> { id: string; name?: string; baseUrl?: string; api?: TApi }
  export interface AuthResult {
    auth: { apiKey?: string; headers?: Record<string, string | null>; baseUrl?: string };
    env?: Record<string, string>; source?: string;
  }
  export interface Usage {
    input: number; output: number; cacheRead: number; cacheWrite: number;
    cacheWrite1h?: number; reasoning?: number; imageOutput?: number; totalTokens: number;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
  }
  export interface AssistantMessageEvent {
    type: "start" | "text_start" | "text_delta" | "text_end" | "thinking_start" | "thinking_delta"
      | "thinking_end" | "toolcall_start" | "toolcall_delta" | "toolcall_end" | "done" | "error";
    delta?: string;
  }
}
declare module "@earendil-works/pi-coding-agent" {
  import type { Api, AssistantMessageEvent, AuthResult, Model, Provider } from "@earendil-works/pi-ai";
  export type ResolvedRequestAuth = { ok: false; error: string }
    | { ok: true; apiKey?: string; headers?: Record<string, string | null>;
        baseUrl?: string; env?: Record<string, string> };
  export interface ExtensionContext {
    model: Model<Api> | undefined;
    ui: { setStatus(k: string, t?: string): void; notify(m: string, t?: "info" | "warning" | "error"): void };
    sessionManager: { getSessionId(): string };
    modelRegistry: {
      getAll(): Model<Api>[]; getProvider(p: string): Provider<Api> | undefined;
      getApiKeyAndHeaders(m: Model<Api>): Promise<ResolvedRequestAuth>;
      getProviderAuth(p: string): Promise<AuthResult | undefined>; isUsingOAuth(m: Model<Api>): boolean;
    };
  }
  export interface ExtensionCommandContext extends ExtensionContext {}
  type VR = Promise<void> | void;
  type ME = { message?: unknown } | void | Promise<{ message?: unknown } | void>;
  type Cmd = { description?: string; handler: (a: string, c: ExtensionCommandContext) => Promise<void> };
  export interface ExtensionAPI {
    registerCommand(n: string, o: Cmd): void;
    on(e: "session_start" | "session_shutdown" | "agent_start" | "model_select",
      h: (e: unknown, c: ExtensionContext) => VR): () => void;
    on(e: "before_provider_request",
      h: (e: { type: "before_provider_request"; payload: unknown }, c: ExtensionContext) => unknown): () => void;
    on(e: "message_start",
      h: (e: { type: "message_start"; message: unknown }, c: ExtensionContext) => VR): () => void;
    on(e: "message_update", h: (e: { type: "message_update"; message: unknown;
      assistantMessageEvent: AssistantMessageEvent }, c: ExtensionContext) => VR): () => void;
    on(e: "message_end", h: (e: { type: "message_end"; message: unknown }, c: ExtensionContext) => ME): () => void;
  }
}
