import type { MercuryApiAccount, MercuryApiEvent, MercuryApiTransaction } from "./types.ts";

export interface MercuryPage {
  nextPage?: string | null;
  previousPage?: string | null;
}

export interface MercuryClient {
  getAccounts(): Promise<MercuryApiAccount[]>;
  getTransactions(options?: {
    limit?: number;
    maxPages?: number;
  }): Promise<MercuryApiTransaction[]>;
  getTransaction(id: string): Promise<MercuryApiTransaction | null>;
  getEvents(options?: {
    startCursor?: string | null;
    limit?: number;
    maxPages?: number;
  }): Promise<{ events: MercuryApiEvent[]; nextCursor: string | null; hasMore?: boolean }>;
}

const DEFAULT_BASE = "https://api.mercury.com/api/v1";

export function createMercuryClient(token: string, baseUrl: string = DEFAULT_BASE): MercuryClient {
  const normalizedBase = baseUrl.replace(/\/+$/, "");

  async function requestJson<T>(path: string): Promise<{ status: number; data: T | null }> {
    const res = await fetch(`${normalizedBase}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        "User-Agent": "SimpleMercury/0.1",
      },
    });
    if (res.status === 404 && path.startsWith("/transaction/")) {
      return { status: 404, data: null };
    }
    if (!res.ok) {
      throw new Error(`Mercury API request failed (${res.status})`);
    }
    const data = (await res.json()) as T;
    return { status: res.status, data };
  }

  return {
    async getAccounts(): Promise<MercuryApiAccount[]> {
      const { data } = await requestJson<{ accounts?: MercuryApiAccount[] }>("/accounts");
      if (!Array.isArray(data?.accounts)) throw new Error("Invalid accounts response");
      return data.accounts;
    },

    async getTransactions(options?: {
      limit?: number;
      maxPages?: number;
    }): Promise<MercuryApiTransaction[]> {
      const limit = options?.limit ?? 100;
      const maxPages = options?.maxPages ?? 5;
      const results: MercuryApiTransaction[] = [];
      let cursor: string | null = null;

      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        const params = new URLSearchParams({ limit: String(limit) });
        if (cursor) params.set("start_after", cursor);
        const { data } = await requestJson<{
          transactions?: MercuryApiTransaction[];
          page?: MercuryPage;
        }>(`/transactions?${params.toString()}`);

        if (!Array.isArray(data?.transactions)) throw new Error("Invalid transactions response");
        const batch = data.transactions;
        results.push(...batch);
        cursor = data?.page?.nextPage ?? null;
        if (!cursor || batch.length === 0) break;
      }

      return results;
    },

    async getTransaction(id: string): Promise<MercuryApiTransaction | null> {
      const { data } = await requestJson<MercuryApiTransaction>(
        `/transaction/${encodeURIComponent(id)}`,
      );
      return data;
    },

    async getEvents(options?: {
      startCursor?: string | null;
      limit?: number;
      maxPages?: number;
    }): Promise<{ events: MercuryApiEvent[]; nextCursor: string | null; hasMore?: boolean }> {
      const limit = options?.limit ?? 100;
      const maxPages = options?.maxPages ?? 5;
      const events: MercuryApiEvent[] = [];
      let cursor: string | null = options?.startCursor ?? null;
      let hasMore = false;

      for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
        const params = new URLSearchParams({ limit: String(limit) });
        if (cursor) params.set("start_after", cursor);
        const { data } = await requestJson<{
          events?: MercuryApiEvent[];
          page?: MercuryPage;
        }>(`/events?${params.toString()}`);

        if (!Array.isArray(data?.events)) throw new Error("Invalid events response");
        const batch = data.events;
        events.push(...batch);
        const nextPage = data?.page?.nextPage ?? null;
        if (nextPage == null) {
          hasMore = false;
          break;
        }
        if (typeof nextPage !== "string" || !nextPage || nextPage === cursor || !batch.length) {
          throw new Error("Invalid events cursor");
        }
        hasMore = true;
        cursor = nextPage;
      }

      return { events, nextCursor: cursor, hasMore };
    },
  };
}
