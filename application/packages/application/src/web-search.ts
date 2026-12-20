import type { PlatformActor, PlatformStore } from "../../platform/src/store.js";
import {
  type WebSearchCredentials,
  WebSearchCredentialUnavailable,
} from "../../platform/src/web-search-credentials.js";
import {
  webSearchSettingsSchema,
  type WebSearchProvider,
} from "../../core/src/web-search-settings.js";
import { createWebSearch, webSearchPage } from "./web-search-providers.js";

export class WebSearch {
  constructor(
    private readonly platform: PlatformStore,
    private readonly credentials: WebSearchCredentials,
    private readonly providerSearch = createWebSearch(),
  ) {}

  async read(actor: PlatformActor) {
    return webSearchSettingsSchema.parse({
      apiKeysAvailable: this.credentials.available,
      sources: await this.platform.readWebSearchSettings(actor),
    });
  }

  control(actor: PlatformActor, command: unknown, assertActive: () => void) {
    return this.platform.updateWebSearchSettings(
      actor,
      command,
      this.credentials,
      assertActive,
    );
  }

  async enabledSources(
    actor: PlatformActor,
  ): Promise<`host:${WebSearchProvider}`[]> {
    const providers =
      await this.platform.enabledWebSearchProvidersForInvocation(actor);
    if (!this.credentials.available) return [];
    return providers.map((provider) => `host:${provider}` as const);
  }

  async search(
    actor: PlatformActor,
    provider: WebSearchProvider,
    query: string,
    limit: number,
  ) {
    let key: string | null;
    try {
      key = await this.platform.webSearchKeyForInvocation(
        actor,
        provider,
        this.credentials,
      );
    } catch (error) {
      if (!(error instanceof WebSearchCredentialUnavailable)) throw error;
      return webSearchPage(provider, "credentials_unavailable");
    }
    return key === null
      ? webSearchPage(provider, "disabled")
      : this.providerSearch(provider, key, query, limit);
  }
}
