import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

async function savedKey(name, backend, adminKey, fetchImpl) {
  try {
    const response = await fetchImpl(backend + "/api/query", {
      method: "POST",
      headers: { Authorization: "Convex " + adminKey, "Content-Type": "application/json" },
      body: JSON.stringify({ path: "_system/cli/queryEnvironmentVariables:get", args: { name }, format: "json" }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) {
      const result = await response.json();
      if (result.status === "success") {
        if (result.value === null) return undefined;
        if (result.value?.name === name && typeof result.value.value === "string") return result.value.value;
      }
    }
  } catch {
    // A JSON parser error can include the secret.
  }
  throw new Error("Could not read " + name + " from the local backend. Refusing to replace the Convex Auth keys.");
}

function signingKey(pem) {
  try {
    // The Convex Auth CLI separates PEM lines with spaces. Compose also accepts multiline and escaped keys.
    const body = /^-{5}BEGIN PRIVATE KEY-{5} ([A-Za-z0-9+/ ]+={0,2}) -{5}END PRIVATE KEY-{5}$/
      .exec(pem.replace(/\\r\\n|\\n/g, "\n").trim().replace(/\s+/g, " "))?.[1]?.replaceAll(" ", "");
    if (body) {
      const key = createPrivateKey({ key: Buffer.from(body, "base64"), type: "pkcs8", format: "der" });
      const bits = key.asymmetricKeyDetails?.modulusLength;
      const probe = Buffer.from("Convex Auth");
      if (key.asymmetricKeyType === "rsa" && bits >= 2048 && bits <= 8192 &&
          key.export({ type: "pkcs8", format: "der" }).toString("base64") === body &&
          verify("sha256", probe, createPublicKey(key), sign("sha256", probe, key))) return key;
    }
  } catch {}
  throw new Error("JWT_PRIVATE_KEY must be an unencrypted PKCS#8 RSA private key (2048 to 8192 bits).");
}

function matchesPublicKey(raw, { n, e }) {
  try {
    const { keys } = JSON.parse(raw);
    if (!Array.isArray(keys) || keys.length !== 1) return false;
    const [key] = keys;
    return key.kty === "RSA" && key.n === n && key.e === e &&
      (key.use === undefined || key.use === "sig") && (key.alg === undefined || key.alg === "RS256") &&
      (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.length === 1 && key.key_ops[0] === "verify")) &&
      !["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((field) => field in key);
  } catch {
    return false;
  }
}

export async function convexAuthKeys(env, backend, fetchImpl) {
  let { JWT_PRIVATE_KEY: pem, JWKS: jwks } = env;
  if (pem === undefined && jwks === undefined) {
    [pem, jwks] = await Promise.all(["JWT_PRIVATE_KEY", "JWKS"].map((name) =>
      savedKey(name, backend, env.CONVEX_SELF_HOSTED_ADMIN_KEY, fetchImpl)));
  }
  if ((pem === undefined) !== (jwks === undefined)) {
    throw new Error("Set JWT_PRIVATE_KEY and JWKS together for Convex Auth. The local backend keeps the pair across restarts.");
  }
  const privateKey = pem === undefined ? generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey : signingKey(pem);
  const publicKey = createPublicKey(privateKey);
  if (env.CANON_SERVICE_JWT_PRIVATE_KEY && publicKey.equals(createPublicKey(env.CANON_SERVICE_JWT_PRIVATE_KEY))) {
    throw new Error("Convex Auth needs its own JWT_PRIVATE_KEY. Keep the Canon service key separate.");
  }
  const jwk = publicKey.export({ format: "jwk" });
  if (jwks !== undefined && !matchesPublicKey(jwks, jwk)) {
    throw new Error("JWKS must contain one public RS256 signing key matching JWT_PRIVATE_KEY.");
  }
  return {
    JWT_PRIVATE_KEY: privateKey.export({ type: "pkcs8", format: "pem" }).trimEnd(),
    JWKS: JSON.stringify({ keys: [{ ...jwk, use: "sig", alg: "RS256" }] }),
  };
}

// Convex discovers the issuer at the public URL in the token. A published host port may have no listener inside Docker.
export async function startAuthDiscovery({ CANON_AUTH, CONVEX_SITE_ORIGIN, PORT }, backendSite) {
  if (CANON_AUTH !== "convex") return;
  const { hostname, pathname, protocol, port } = new URL(CONVEX_SITE_ORIGIN);
  if (protocol !== "http:" || pathname !== "/convex-site" || !["localhost", "127.0.0.1", "[::1]"].includes(hostname)) return;
  const host = hostname === "[::1]" ? "::1" : "127.0.0.1";
  const published = Number(port || 80);
  if (published === Number(PORT || "3000") && host === "127.0.0.1") return;
  if ([0, 3210, 3211, 8787, 8790].includes(published)) {
    throw new Error("Convex Auth needs a free loopback port for SITE_URL. Avoid ports 0, 3210, 3211, 8787, and 8790.");
  }
  const routes = new Map(["openid-configuration", "jwks.json"].map((file) => [
    "/convex-site/.well-known/" + file, backendSite + "/.well-known/" + file,
  ]));
  const server = createServer(async (request, response) => {
    const target = routes.get(request.url);
    if (request.method !== "GET" || !target) return response.writeHead(404).end();
    try {
      const result = await fetch(target, { redirect: "error", signal: AbortSignal.timeout(5000) });
      if (!result.ok) return response.writeHead(502).end();
      const body = await result.arrayBuffer();
      response.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": result.headers.get("cache-control") ?? "no-store",
      }).end(new Uint8Array(body));
    } catch {
      response.writeHead(502).end();
    }
  });
  server.listen(published, host);
  await once(server, "listening");
  return server;
}
