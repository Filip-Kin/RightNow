// Consumer side: pull sealed records over REST and open them locally.
import {
    deriveGrantKeys, fromBase64Url, grantKeyFingerprint, openRecord, parseGrantString, unwrapGrantKey,
    type GrantKeys, type RecordData, type SealedRecord, type WrappedKey,
} from "./grant-crypto.js";

export const DEFAULT_BASE_URL = "https://rightnow.filipkin.com";

/** A record as it now stands. A deletion carries no data, only the id. */
export type LiveRecord = RecordData & { recordId: string; updatedAt: number; deleted: false };
export type DeletedRecord = { kind: "deleted"; recordId: string; updatedAt: number; deleted: true };
export type GrantRecord = LiveRecord | DeletedRecord;

export interface PullResult {
    records: GrantRecord[];
    /** Pass back as `since`. Store it after the records are safely written. */
    cursor: string;
    more: boolean;
    /** Record ids that could not be decrypted. */
    failed: string[];
}

export class RightNowError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
        this.name = "RightNowError";
    }
}

export interface ClientOptions {
    baseUrl?: string;
    /** "rightnow-grant:v1:<grant id>:<token>" as shown by the RightNow app. */
    grant: string;
    /** The private key from generateKeypair(), as bytes or base64url. */
    privateKey: Uint8Array | string;
    fetch?: (url: string, init: { headers: Record<string, string> }) => Promise<Response>;
}

const MAX_RATE_WAITS = 3;

export class RightNowClient {
    readonly grantId: string;
    private readonly token: string;
    private readonly fingerprint: string;
    private readonly privateKey: Uint8Array;
    private readonly baseUrl: string;
    private readonly fetcher: NonNullable<ClientOptions["fetch"]>;
    private keys: GrantKeys | null = null;

    constructor(options: ClientOptions) {
        const grant = parseGrantString(options.grant);
        this.grantId = grant.grantId;
        this.token = grant.token;
        this.fingerprint = grant.fingerprint;
        this.privateKey = typeof options.privateKey === "string" ? fromBase64Url(options.privateKey) : options.privateKey;
        this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
        this.fetcher = options.fetch ?? ((url, init) => fetch(url, init));
    }

    private async get<T>(path: string): Promise<T> {
        for (let waits = 0; ; waits++) {
            const res = await this.fetcher(this.baseUrl + path, { headers: { authorization: `Bearer ${this.token}` } });
            if (res.status === 429 && waits < MAX_RATE_WAITS) {
                const seconds = Number(res.headers.get("retry-after")) || 60;
                await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
                continue;
            }
            if (!res.ok) {
                const body = (await res.json().catch(() => null)) as { error?: string } | null;
                throw new RightNowError(res.status, body?.error ?? `HTTP ${res.status}`);
            }
            return (await res.json()) as T;
        }
    }

    /** Fetches the wrapped grant key and opens it. Throws on a wrong private key,
     *  or on a key that is not the one named in the grant code. */
    async connect(): Promise<void> {
        if (this.keys) return;
        const info = await this.get<{ grantId: string; wrappedKey: WrappedKey }>("/v1/grant");
        let grantKey: Uint8Array;
        try {
            grantKey = unwrapGrantKey(info.wrappedKey, this.privateKey);
        } catch {
            throw new RightNowError(0, "Private key does not match this grant");
        }
        if (grantKeyFingerprint(grantKey) !== this.fingerprint) {
            throw new RightNowError(0, "Grant key does not match the grant code");
        }
        this.keys = deriveGrantKeys(grantKey);
    }

    /** One page of changes after `since` (all records when omitted). */
    async pull(options: { since?: string; limit?: number } = {}): Promise<PullResult> {
        await this.connect();
        const keys = this.keys as GrantKeys;
        const query = new URLSearchParams();
        if (options.since) query.set("since", options.since);
        if (options.limit) query.set("limit", String(options.limit));
        const page = await this.get<{ records: SealedRecord[]; cursor: string; more: boolean }>(
            `/v1/grant/records${query.size ? `?${query}` : ""}`,
        );
        const records: GrantRecord[] = [];
        const failed: string[] = [];
        for (const r of page.records) {
            try {
                const data = openRecord(keys, r);
                const at = { recordId: r.recordId, updatedAt: r.updatedAt };
                records.push(data ? { ...data, ...at, deleted: false } : { kind: "deleted", ...at, deleted: true });
            } catch {
                failed.push(r.recordId);
            }
        }
        return { records, cursor: page.cursor, more: page.more, failed };
    }

    /** Every change after `since`, across pages. */
    async pullAll(options: { since?: string } = {}): Promise<Omit<PullResult, "more">> {
        const records: GrantRecord[] = [];
        const failed: string[] = [];
        let since = options.since;
        for (;;) {
            const page = await this.pull({ since });
            records.push(...page.records);
            failed.push(...page.failed);
            since = page.cursor || undefined;
            if (!page.more) return { records, failed, cursor: page.cursor };
        }
    }
}
