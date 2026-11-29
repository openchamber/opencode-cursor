/**
 * OpenCode 2 plugin entry for opencode-cursor.
 *
 * OpenCode 2 replaced the V1 "async function returning hooks" plugin shape
 * with a definition object: `{ id, setup(ctx) }`. The upstream V1 hooks map
 * onto V2 domains:
 *
 *   config        -> ctx.provider.transform(...)
 *   chat.headers  -> ctx.session.hook("model.request", ...)
 *   chat.params   -> ctx.session.hook("context", ...)
 *   auth          -> ctx.integration.transform(...) + OAuth method
 *
 * The Cursor HTTP proxy, OAuth flow, catalog discovery and protocol bridge are
 * unchanged and reused from the V1 implementation.
 */
import { Integration, Model, Plugin, Provider } from "@opencode/plugin";
import { refreshCursorToken } from "./auth.js";
import {
  getPendingCursorLogin,
  startCursorBrowserLogin,
  waitForCursorBrowserLogin,
  type CursorBrowserLoginResult,
} from "./auth-login.js";
import {
  ensureValidAccessToken,
  type CursorOAuthCredential,
} from "./auth/credential-manager.js";
import {
  readStoredCursorAuth,
  writeStoredCursorAuth,
} from "./auth/opencode-auth-store.js";
import {
  CURSOR_SELECTION_HEADER,
  encodeCursorModelSelection,
  resolveCursorModelSelection,
} from "./model-selection.js";
import {
  clearModelCache,
  getCursorModels,
  LOGIN_PLACEHOLDER_MODELS,
  type CursorModel,
} from "./models.js";
import { startProxy, stopProxy } from "./proxy.js";
import {
  CURSOR_PROVIDER_ID,
  CURSOR_VARIANT_OPTION,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
  DEFAULT_MODEL_ID,
} from "./shared/constants.js";
import { log } from "./shared/log.js";

/**
 * V2 providers name their SDK package through this field. The `aisdk:` prefix
 * is the form the V2 config accepts for AI SDK packages (same as the user's
 * OpenRouter provider entry).
 */
const V2_PROVIDER_PACKAGE = "aisdk:@ai-sdk/openai-compatible";
const PROXY_API_KEY = "cursor-proxy";
const DISCOVERY_TIMEOUT_MS = 8_000;
const LOGIN_DISCOVERY_TIMEOUT_MS = 15_000;

type Ctx = Plugin.Context;

type RuntimeState = {
  auth?: CursorOAuthCredential;
  models: CursorModel[];
  baseURL?: string;
};

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timeout")), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * A genuine Cursor API key can be exchanged for OAuth tokens by the same
 * endpoint that refreshes OAuth credentials. Reject obviously unrelated keys
 * (the V2 credential store currently holds a `grok_...` key under `cursor`)
 * so a wrong credential does not produce a stream of 401s.
 */
function looksLikeCursorKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 20) return false;
  if (value.split(".").length === 3) return true;
  return /^(key_|crsr_|cursor_)/i.test(value);
}

/**
 * Resolve credentials for the proxy. V2 keeps credentials in its own store,
 * while the upstream plugin persists OAuth tokens in auth.json. Prefer a V2
 * OAuth credential when present, then fall back to auth.json.
 */
async function resolveStoredAuth(
  ctx: Ctx,
): Promise<CursorOAuthCredential | undefined> {
  try {
    const connection = await ctx.integration.connection.active(
      CURSOR_PROVIDER_ID,
    );
    if (connection) {
      const credential = await ctx.integration.connection.resolve(connection);
      if (credential) {
        if (
          credential.type === "oauth" &&
          typeof credential.refresh === "string" &&
          credential.refresh.length > 0
        ) {
          return {
            type: "oauth",
            access: credential.access,
            refresh: credential.refresh,
            expires: credential.expires,
          };
        }
        if (credential.type === "key" && looksLikeCursorKey(credential.key)) {
          // Exchange the API key for an access token on first use.
          return { type: "oauth", refresh: credential.key, expires: 0 };
        }
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`[opencode-cursor] could not read V2 credential: ${message}`);
  }

  return readStoredCursorAuth();
}

function pickDefaultModel(models: CursorModel[]): CursorModel | undefined {
  return (
    models.find((model) => model.id === "composer-2") ??
    models.find((model) => model.id === "composer-2-fast") ??
    models.find((model) => model.id === "composer-1.5") ??
    models.find((model) => model.id.startsWith("composer-")) ??
    models[0]
  );
}

function buildModelInfo(
  providerID: Provider.ID,
  model: CursorModel,
  id = model.id,
): Model.Info {
  const contextWindow =
    model.contextWindow > 0 ? model.contextWindow : DEFAULT_CONTEXT_WINDOW;
  const maxTokens =
    model.maxTokens > 0 ? model.maxTokens : DEFAULT_MAX_TOKENS;
  const base = Model.Info.default(
    providerID,
    Model.ID.make(id),
  ) as Model.Info;

  return {
    ...base,
    name: id === DEFAULT_MODEL_ID ? `Default (${model.name})` : model.name,
    capabilities: {
      tools: true,
      input: ["text", "image"],
      output: ["text"],
      temperature: true,
    },
    limit: { context: contextWindow, output: maxTokens },
    variants:
      id === DEFAULT_MODEL_ID
        ? []
        : Object.keys(model.variants).map((key) => ({
            id: Model.VariantID.make(key),
            settings: { [CURSOR_VARIANT_OPTION]: key },
          })),
  } as Model.Info;
}

function buildModelInfos(
  providerID: Provider.ID,
  models: CursorModel[],
): Model.Info[] {
  const infos = models.map((model) => buildModelInfo(providerID, model));
  const defaultModel = pickDefaultModel(models);
  if (
    defaultModel &&
    !models.some((model) => model.id === DEFAULT_MODEL_ID)
  ) {
    infos.push(buildModelInfo(providerID, defaultModel, DEFAULT_MODEL_ID));
  }
  return infos;
}

async function refreshAfterLogin(
  ctx: Ctx,
  state: RuntimeState,
  tokens: CursorBrowserLoginResult,
  getAccessToken: () => Promise<string>,
): Promise<void> {
  state.auth = {
    type: "oauth",
    access: tokens.access,
    refresh: tokens.refresh,
    expires: tokens.expires,
  };
  clearModelCache();

  try {
    const discovered = await withTimeout(
      getCursorModels(tokens.access),
      LOGIN_DISCOVERY_TIMEOUT_MS,
    );
    if (discovered.length > 0) state.models = discovered;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`[opencode-cursor] model discovery after login failed: ${message}`);
  }

  try {
    // startProxy updates the model list even when the listener already runs.
    await startProxy(getAccessToken, state.models);
    await ctx.provider.reload();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.warn(`[opencode-cursor] provider reload after login failed: ${message}`);
  }
}

export const cursorV2Plugin = Plugin.define({
  id: "cursor",
  async setup(ctx: Ctx) {
    const state: RuntimeState = { models: [] };

    const persistAuth = (credential: CursorOAuthCredential) => {
      state.auth = credential;
      writeStoredCursorAuth(credential);
    };

    const getAccessToken = async (): Promise<string> => {
      if (!state.auth) state.auth = await resolveStoredAuth(ctx);
      if (!state.auth) {
        throw new Error(
          "Cursor is not signed in. Run `opencode auth login cursor` or sign in from the provider settings.",
        );
      }
      const token = await ensureValidAccessToken({
        auth: state.auth,
        persist: persistAuth,
      });
      if (!token) throw new Error("Cursor access token unavailable");
      return token;
    };

    state.auth = await resolveStoredAuth(ctx);

    let accessToken: string | undefined;
    if (state.auth) {
      try {
        accessToken = await ensureValidAccessToken({
          auth: state.auth,
          persist: persistAuth,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn(`[opencode-cursor] credential refresh failed: ${message}`);
      }
    }

    if (accessToken) {
      try {
        state.models = await withTimeout(
          getCursorModels(accessToken),
          DISCOVERY_TIMEOUT_MS,
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log.warn(`[opencode-cursor] model discovery failed: ${message}`);
      }
    }

    if (state.models.length === 0) {
      // Keep the provider visible while signed out; V2 drops providers that
      // expose no models.
      state.models = LOGIN_PLACEHOLDER_MODELS;
    }

    const port = await startProxy(getAccessToken, state.models);
    state.baseURL = `http://localhost:${port}/v1`;

    const providerID = Provider.ID.make(CURSOR_PROVIDER_ID);

    await ctx.provider.transform((editor) => {
      const models = buildModelInfos(providerID, state.models);
      const baseURL = state.baseURL;
      if (!baseURL) return;

      const existing = editor.get(providerID);
      if (existing) {
        editor.update(providerID, (provider) => {
          provider.name = "Cursor";
          provider.activation = "enabled";
          provider.package = V2_PROVIDER_PACKAGE;
          provider.settings = {
            ...provider.settings,
            baseURL,
            apiKey: PROXY_API_KEY,
            includeUsage: true,
          };
        });
        editor.models.set(providerID, models);
        return;
      }

      const info: Provider.Info = {
        ...Provider.Info.empty(providerID),
        name: "Cursor",
        activation: "enabled",
        package: V2_PROVIDER_PACKAGE,
        integrationID: CURSOR_PROVIDER_ID as Provider.Info["integrationID"],
        settings: {
          baseURL,
          apiKey: PROXY_API_KEY,
          includeUsage: true,
        },
      };
      editor.add({ info, models });
    });

    await ctx.session.hook(
      "model.request",
      (event) => {
        const selected = resolveCursorModelSelection(
          state.models,
          event.model.id,
          event.model.variant,
        );
        if (selected) {
          event.headers[CURSOR_SELECTION_HEADER] =
            encodeCursorModelSelection(selected);
        }
      },
      { providerID },
    );

    await ctx.session.hook(
      "context",
      (event) => {
        delete (event.options as Record<string, unknown>).reasoningEffort;
        delete (event.options as Record<string, unknown>)[CURSOR_VARIANT_OPTION];
      },
      { providerID },
    );

    await ctx.integration.transform((editor) => {
      editor.update(CURSOR_PROVIDER_ID, (integration) => {
        integration.name = "Cursor";
      });

      editor.method.update({
        integrationID:
          CURSOR_PROVIDER_ID as unknown as Parameters<
            typeof editor.method.update
          >[0]["integrationID"],
        method: {
          id: "oauth",
          type: "oauth",
          label: "Sign in with Cursor",
        },
        authorize: async () => {
          const pending = getPendingCursorLogin();
          const login =
            pending && !pending.completed
              ? pending
              : await startCursorBrowserLogin();

          return {
            url: login.url,
            instructions:
              "Open this URL in your browser and approve access. Cursor tokens stay on this machine.",
            mode: "auto" as const,
            callback: (async () => {
              const tokens = await waitForCursorBrowserLogin();
              await refreshAfterLogin(ctx, state, tokens, getAccessToken);
              return {
                type: "oauth" as const,
                methodID: Integration.MethodID.make("oauth"),
                refresh: tokens.refresh,
                access: tokens.access,
                expires: tokens.expires,
              };
            })(),
          };
        },
        refresh: async (credential) => {
          const refreshed = await refreshCursorToken(credential.refresh);
          return {
            ...credential,
            access: refreshed.access,
            refresh: refreshed.refresh,
            expires: refreshed.expires,
          };
        },
      });
    });

    log.info(
      `[opencode-cursor] V2 provider ready on ${state.baseURL} with ${state.models.length} model(s)`,
    );

    // OpenCode reloads plugins when their files change. Without this, every
    // reload leaves the previous bridge pool running (two node processes per
    // reload) until the server exits.
    return () => {
      stopProxy();
    };
  },
});
