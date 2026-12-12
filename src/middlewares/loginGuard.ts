import { createHmac, randomBytes } from "node:crypto";
import { isIP } from "node:net";

export class LoginThrottledError extends Error {
  constructor(readonly retryAfter: number) {
    super("Muitas tentativas de acesso. Aguarde e tente novamente.");
    this.name = "LoginThrottledError";
  }
}

type Bucket = { until: number; count: number };
type Rule = readonly [limit: number, windowMs: number];
type Scope = "origin" | "identifier" | "pair" | "account";
type Budget = { scope: Scope; key: string };
type Options = {
  clock?: () => number;
  maxBuckets?: number;
  maxConcurrent?: number;
  rules?: Partial<Record<Scope, Rule>>;
};

const minute = 60_000;

export function normalizeLogin(body: {
  identifier?: unknown;
  email?: unknown;
  phone?: unknown;
  password?: unknown;
} = {}) {
  const input = body.identifier || body.email || body.phone;
  const identifier =
    typeof input === "string"
      ? input.trim()
      : typeof input === "number" && Number.isSafeInteger(input) && input > 0
        ? String(input)
        : "";
  if (!identifier || identifier.length > 254 ||
      typeof body.password !== "string" || !body.password || body.password.length > 4096) {
    return null;
  }

  return {
    identifier: identifier.includes("@") ? identifier.toLowerCase() : identifier,
    password: body.password,
  };
}

function normalizeIp(value = "") {
  const normalized = value.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  if (isIP(normalized) === 6) {
    try { return new URL(`http://[${normalized}]/`).hostname.slice(1, -1); }
    catch { return ""; }
  }
  return normalized;
}

export function loginOrigin(
  socketAddress: string | undefined,
  forwarded: string | undefined,
  trustedProxyIps = "",
  behindProxy = false,
) {
  const socket = normalizeIp(socketAddress);
  const proxies = new Set(trustedProxyIps.split(",").map(normalizeIp).filter(ip => isIP(ip)));
  if (proxies.has(socket)) {
    const chain = forwarded?.split(",");
    const last = normalizeIp(chain?.[chain.length - 1]);
    if (isIP(last)) return last;
  }
  // An unknown proxy origin must not silently pool all customers into one budget.
  return !behindProxy && isIP(socket) ? socket : null;
}

export function createLoginGuard({
  clock = Date.now,
  maxBuckets = 20_000,
  maxConcurrent = 8,
  rules: overrides = {},
}: Options = {}) {
  const rules: Record<Scope, Rule> = {
    origin: [90, minute],
    identifier: [10, 5 * minute],
    pair: [5, 5 * minute],
    account: [10, 5 * minute],
    ...overrides,
  };
  const buckets = new Map<string, Bucket>();
  const keySecret = randomBytes(32);
  let active = 0;
  let nextSweep = 0;

  const budget = (scope: Scope, ...values: string[]): Budget => ({
    scope,
    key: createHmac("sha256", keySecret).update(JSON.stringify([scope, ...values])).digest("base64"),
  });

  function hold(budgets: Budget[], time: number) {
    if (time >= nextSweep) {
      for (const [key, bucket] of buckets) if (bucket.until <= time) buckets.delete(key);
      nextSweep = time + 15_000;
    }
    let retry = 0;
    let newKeys = 0;
    for (const { scope, key } of budgets) {
      const current = buckets.get(key);
      if (!current) newKeys++;
      if (current && current.until > time && current.count >= rules[scope][0]) {
        retry = Math.max(retry, Math.ceil((current.until - time) / 1_000));
      }
    }
    if (retry) throw new LoginThrottledError(retry);
    if (buckets.size + newKeys > maxBuckets) throw new LoginThrottledError(15);
    return budgets.map(({ scope, key }) => {
      let bucket = buckets.get(key);
      if (!bucket || bucket.until <= time) {
        bucket = { until: time + rules[scope][1], count: 0 };
        buckets.set(key, bucket);
      }
      bucket.count++;
      return { scope, bucket };
    });
  }

  return {
    start(identifier: string, origin: string | null) {
      if (active >= maxConcurrent) throw new LoginThrottledError(1);
      const held = hold([
        ...(origin ? [budget("origin", origin), budget("pair", identifier, origin)] : []),
        budget("identifier", identifier),
      ], clock());
      active++;
      let finished = false;
      return {
        checkAccount(accountId: string) {
          if (finished || held.some(entry => entry.scope === "account")) return;
          held.push(...hold([budget("account", accountId)], clock()));
        },
        finish(success: boolean) {
          if (finished) return;
          finished = true;
          active--;
          if (success) {
            for (const { scope, bucket } of held) if (scope !== "origin") bucket.count--;
          }
        },
      };
    },
  };
}
