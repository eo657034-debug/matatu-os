#!/usr/bin/env node
/**
 * Local production rehearsal.
 *
 * Runs the built API with NODE_ENV=production against a throwaway PostgreSQL
 * database, behind a TLS proxy that mirrors deploy/Caddyfile.example, and
 * serves the four release bundles. Every launch-critical behaviour is checked:
 * production config validation, loopback-only binding, HTTPS headers, CORS,
 * login and authenticated reads, metrics auth, callback auth and budget, and
 * the PWA shells.
 *
 * It never touches the database in DATABASE_URL: it creates
 * matatu_os_rehearsal_<random>, applies migrations, and drops it afterwards.
 * Neither the real hostnames nor Daraja/SMS credentials are needed; payments
 * that require a provider account are expected to refuse, which is checked
 * separately by the test suite.
 *
 * Usage: corepack pnpm rehearse:production [--keep]
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const keep = process.argv.includes("--keep");
const domain = "rehearsal.local";
const appHosts = {
  admin: `admin.${domain}`,
  creator: `creator.${domain}`,
  driver: `driver.${domain}`,
  passenger: `ride.${domain}`
};
const apiHost = `api.${domain}`;

const results = [];
function pass(name) {
  results.push({ name, ok: true });
  console.log(`PASS  ${name}`);
}
function fail(name, error) {
  results.push({ name, ok: false, error });
  console.log(`FAIL  ${name}\n      ${error}`);
}
async function check(name, fn) {
  try {
    await fn();
    pass(name);
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error));
  }
}
function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function baseDatabaseUrl() {
  if (!process.env.DATABASE_URL) {
    const envFile = resolve(root, ".env");
    if (!existsSync(envFile)) throw new Error("DATABASE_URL is not set and no .env file exists");
    process.loadEnvFile(envFile);
  }
  const value = process.env.DATABASE_URL;
  if (!value) throw new Error("DATABASE_URL is not set");
  return value;
}

/** Child environment for the API: only OS basics, never the developer's .env. */
function cleanEnv() {
  const keepKeys = process.platform === "win32"
    ? ["PATH", "SystemRoot", "windir", "TEMP", "TMP", "PATHEXT", "ComSpec", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "NUMBER_OF_PROCESSORS", "OS"]
    : ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];
  return Object.fromEntries(keepKeys.filter((key) => process.env[key] !== undefined).map((key) => [key, process.env[key]]));
}

function run(label, command, args, options = {}) {
  // Windows needs a shell to resolve corepack.cmd; pass the whole command as
  // one string so Node does not warn about unescaped shell arguments.
  const useShell = process.platform === "win32";
  const result = spawnSync(
    useShell ? [command, ...args].join(" ") : command,
    useShell ? [] : args,
    { cwd: root, stdio: "inherit", shell: useShell, ...options }
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}`);
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => resolvePort(port));
    });
  });
}

async function waitForApi(port, deadlineMs) {
  const started = Date.now();
  while (Date.now() - started < deadlineMs) {
    try {
      const status = await new Promise((resolveStatus) => {
        const req = httpRequest({ host: "127.0.0.1", port, path: "/api/v1/health/ready", timeout: 1000 }, (res) => {
          res.resume();
          resolveStatus(res.statusCode);
        });
        req.on("error", () => resolveStatus(0));
        req.on("timeout", () => { req.destroy(); resolveStatus(0); });
        req.end();
      });
      if (status === 200) return;
    } catch {
      // keep polling until the deadline
    }
    await new Promise((wake) => setTimeout(wake, 300));
  }
  throw new Error(`API did not become ready within ${deadlineMs} ms`);
}

function renderCertificates(tempDir, hosts) {
  const certPath = join(tempDir, "cert.pem");
  const keyPath = join(tempDir, "key.pem");
  const san = hosts.map((host) => `DNS:${host}`).join(",");
  const result = spawnSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes", "-days", "2",
    "-keyout", keyPath, "-out", certPath,
    "-subj", `/CN=${apiHost}`,
    "-addext", `subjectAltName=${san}`
  ], { encoding: "utf8" });
  if (result.error) throw new Error(`openssl is required for the TLS rehearsal: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`openssl failed: ${result.stderr.trim()}`);
  return { certPath, keyPath };
}

function staticHandler() {
  const mime = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".webmanifest": "application/manifest+json",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
    ".woff2": "font/woff2"
  };

  return async function serve(req, res, appRoot) {
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(req.url, "https://local").pathname);
    } catch {
      res.writeHead(400).end("Bad request");
      return;
    }

    const relative = pathname.replace(/^\/+/, "");
    let target = relative ? resolve(appRoot, relative) : join(appRoot, "index.html");
    if (!relative) pathname = "/index.html";
    // Never serve outside the bundle directory.
    if (!target.startsWith(appRoot + sep)) {
      res.writeHead(403).end("Forbidden");
      return;
    }

    const cacheControl = pathname.startsWith("/assets/")
      ? "public, max-age=31536000, immutable"
      : pathname.startsWith("/icons/")
        ? "public, max-age=604800"
        : ["/manifest.webmanifest", "/sw.js", "/index.html"].includes(pathname)
          ? "no-cache"
          : pathname === "/offline.html"
            ? "public, max-age=300"
            : null;

    let body;
    try {
      body = await readFile(target);
    } catch {
      // SPA fallback: unknown client routes render the shell.
      target = join(appRoot, "index.html");
      try {
        body = await readFile(target);
        pathname = "/index.html";
      } catch {
        res.writeHead(404).end("Not found");
        return;
      }
    }

    const type = mime[pathname.slice(pathname.lastIndexOf("."))] ?? "application/octet-stream";
    res.setHeader("Content-Type", type);
    if (cacheControl) res.setHeader("Cache-Control", cacheControl);
    res.writeHead(200).end(body);
  };
}

const proxySecurityHeaders = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), payment=(self), geolocation=(self)",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self' https: wss:; worker-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
};

async function main() {
  const tempDir = await mkdtemp(join(tmpdir(), "matatu-rehearsal-"));
  const baseUrl = new URL(baseDatabaseUrl());
  run("Prisma client generation", "corepack", ["pnpm", "exec", "prisma", "generate", "--schema", "prisma/schema.prisma"]);
  const { PrismaClient } = await import("@prisma/client");
  const databaseName = `matatu_os_rehearsal_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const runUrl = new URL(baseUrl);
  runUrl.pathname = `/${databaseName}`;
  const adminUrl = new URL(baseUrl);
  adminUrl.pathname = "/postgres";
  const admin = new PrismaClient({ datasourceUrl: adminUrl.toString() });

  let apiProcess;
  let tlsServer;
  let apiPort;
  let tlsPort;
  let certPem;
  let keyPem;
  let fixturePath;
  const apiLog = [];

  try {
    console.log(`[rehearsal] database ${databaseName}`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${databaseName}"`);

    console.log("[rehearsal] applying migrations");
    const migrateEnv = { ...cleanEnv(), NODE_ENV: "production", DATABASE_URL: runUrl.toString() };
    run("prisma migrate deploy", "corepack", ["pnpm", "exec", "prisma", "migrate", "deploy", "--schema", "prisma/schema.prisma"], { env: migrateEnv });

    console.log("[rehearsal] generating TLS certificate");
    {
      const { certPath, keyPath } = renderCertificates(tempDir, [apiHost, ...Object.values(appHosts)]);
      [certPem, keyPem] = await Promise.all([readFile(certPath, "utf8"), readFile(keyPath, "utf8")]);
    }

    apiPort = await freePort();
    tlsPort = await freePort();
    const apiOrigin = `https://${apiHost}:${tlsPort}`;
    const phone = "+254700900001";
    const password = `Rehearsal-${randomBytes(9).toString("hex")}`;
    const prodEnv = {
      ...cleanEnv(),
      NODE_ENV: "production",
      PORT: String(apiPort),
      DATABASE_URL: runUrl.toString(),
      JWT_SECRET: randomBytes(48).toString("hex"),
      JWT_ISSUER: "matatu-os",
      JWT_AUDIENCE: "matatu-os-users",
      FIELD_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      CREATOR_OWNER_PHONE: phone,
      WEB_ORIGIN: `https://${appHosts.admin}:${tlsPort}`,
      ADDITIONAL_WEB_ORIGINS: [appHosts.creator, appHosts.driver, appHosts.passenger].map((host) => `https://${host}:${tlsPort}`).join(","),
      TRUST_PROXY: "true",
      PUBLIC_API_BASE_URL: apiOrigin,
      MPESA_ENVIRONMENT: "production",
      MPESA_CONSUMER_KEY: "",
      MPESA_CONSUMER_SECRET: "",
      MPESA_SHORT_CODE: "",
      MPESA_PASSKEY: "",
      MPESA_CALLBACK_URL: "",
      MPESA_CALLBACK_TOKEN: "",
      MPESA_INITIATOR_NAME: "",
      MPESA_SECURITY_CREDENTIAL: "",
      MPESA_B2C_RESULT_URL: "",
      MPESA_B2C_QUEUE_TIMEOUT_URL: "",
      SUBSCRIPTION_CALLBACK_URL: "",
      SUBSCRIPTION_CALLBACK_TOKEN: "",
      PAYOUT_MODE: "disabled",
      MFA_REQUIRED_ROLES: "CREATOR,SACCO_ADMIN",
      METRICS_TOKEN: randomBytes(24).toString("hex"),
      LOG_LEVEL: "info",
      RATE_LIMIT_WINDOW_MS: "900000",
      RATE_LIMIT_MAX: "300"
    };

    console.log("[rehearsal] building the API and the four bundles");
    run("api build", "corepack", ["pnpm", "--filter", "@matatu/api", "build"]);
    run("release build", "node", ["scripts/release-build.mjs"], { env: { ...cleanEnv(), VITE_API_URL: apiOrigin } });

    console.log("[rehearsal] creating the rehearsal account and tenant");
    fixturePath = resolve(root, "backend", ".rehearsal-fixture.ts");
    await writeFile(fixturePath, [
      'import { prisma } from "./src/db/prisma.js";',
      'import { hashPassword } from "./src/modules/auth/passwords.js";',
      'import { blindIndexPhone } from "./src/security/fieldCrypto.js";',
      "const phone = process.env.REHEARSAL_PHONE;",
      "const password = process.env.REHEARSAL_PASSWORD;",
      "if (!phone || !password) throw new Error('fixture inputs missing');",
      "const passwordHash = await hashPassword(password);",
      "await prisma.user.upsert({",
      "  where: { phoneHash: blindIndexPhone(phone) },",
      "  create: { phone, phoneHash: blindIndexPhone(phone), displayName: 'Rehearsal Creator', role: 'CREATOR', passwordHash },",
      "  update: { passwordHash }",
      "});",
      "await prisma.sacco.upsert({",
      "  where: { id: 'rehearsal-sacco' },",
      "  create: { id: 'rehearsal-sacco', name: 'Rehearsal SACCO', registration: 'REHEARSAL-001', active: true },",
      "  update: { name: 'Rehearsal SACCO', active: true }",
      "});",
      "await prisma.$disconnect();",
      "console.log('fixture ready');"
    ].join("\n"));
    run("rehearsal fixture", "corepack", ["pnpm", "exec", "tsx", "backend/.rehearsal-fixture.ts"], {
      env: { ...prodEnv, REHEARSAL_PHONE: phone, REHEARSAL_PASSWORD: password }
    });

    // 1. Fail closed: production must not start by guessing the proxy topology.
    await check("production refuses to start without TRUST_PROXY", async () => {
      const withoutProxy = { ...prodEnv, PORT: String(await freePort()) };
      delete withoutProxy.TRUST_PROXY;
      const child = spawn(process.execPath, ["backend/dist/server.js"], { cwd: root, env: withoutProxy });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      const code = await new Promise((resolveCode) => {
        const timer = setTimeout(() => { child.kill(); resolveCode("timeout"); }, 15_000);
        child.on("exit", (exitCode) => { clearTimeout(timer); resolveCode(exitCode); });
      });
      expect(code !== 0 && code !== "timeout", `process exited ${code} instead of refusing to start`);
      expect(/TRUST_PROXY must be set explicitly/.test(output), `refusal did not name TRUST_PROXY: ${output.slice(0, 400)}`);
    });

    console.log(`[rehearsal] starting the API on 127.0.0.1:${apiPort}`);
    apiProcess = spawn(process.execPath, ["backend/dist/server.js"], { cwd: root, env: prodEnv });
    apiProcess.stdout.on("data", (chunk) => apiLog.push(chunk.toString()));
    apiProcess.stderr.on("data", (chunk) => apiLog.push(chunk.toString()));
    await waitForApi(apiPort, 30_000);

    // 2. TLS proxy that mirrors the Caddyfile.
    const serveStatic = staticHandler();
    tlsServer = createHttpsServer({ cert: certPem, key: keyPem }, (req, res) => {
      const host = (req.headers.host ?? "").split(":")[0];
      const clientIp = req.socket.remoteAddress ?? "127.0.0.1";
      if (host === apiHost) {
        const upstream = httpRequest({
          host: "127.0.0.1",
          port: apiPort,
          method: req.method,
          path: req.url,
          headers: {
            ...req.headers,
            host: `127.0.0.1:${apiPort}`,
            "x-forwarded-for": clientIp,
            "x-real-ip": clientIp,
            "x-forwarded-proto": "https"
          }
        }, (upstreamResponse) => {
          const headers = { ...upstreamResponse.headers, "cache-control": "no-store" };
          res.writeHead(upstreamResponse.statusCode ?? 502, headers);
          upstreamResponse.pipe(res);
        });
        upstream.on("error", () => {
          if (!res.headersSent) res.writeHead(502);
          res.end("Bad gateway");
        });
        req.pipe(upstream);
        return;
      }

      const app = Object.entries(appHosts).find(([, candidate]) => candidate === host)?.[0];
      if (!app) {
        res.writeHead(404).end("Unknown host");
        return;
      }
      for (const [name, value] of Object.entries(proxySecurityHeaders)) res.setHeader(name, value);
      void serveStatic(req, res, resolve(root, "release", app));
    });
    await new Promise((resolveListen, reject) => {
      tlsServer.once("error", reject);
      tlsServer.listen(tlsPort, "127.0.0.1", resolveListen);
    });

    function tlsRequest(host, path, options = {}) {
      return new Promise((resolveResponse, reject) => {
        const payload = options.body === undefined
          ? undefined
          : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
        const headers = { host, ...(options.headers ?? {}) };
        if (payload !== undefined) {
          headers["content-type"] = headers["content-type"] ?? "application/json";
          headers["content-length"] = Buffer.byteLength(payload);
        }
        const req = httpsRequest({
          host: "127.0.0.1",
          port: tlsPort,
          servername: host,
          ca: certPem,
          rejectUnauthorized: true,
          method: options.method ?? "GET",
          path,
          headers
        }, (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolveResponse({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        if (payload !== undefined) req.write(payload);
        req.end();
      });
    }

    const adminOrigin = `https://${appHosts.admin}:${tlsPort}`;
    let accessToken = "";
    let refreshToken = "";

    await check("health endpoints answer over HTTPS", async () => {
      for (const path of ["/api/v1/health/live", "/api/v1/health/ready"]) {
        const response = await tlsRequest(apiHost, path);
        expect(response.status === 200, `${path} returned ${response.status}: ${response.body.slice(0, 200)}`);
        const body = JSON.parse(response.body);
        expect(body.status === "ok" || body.status === "ready", `${path} body ${response.body}`);
      }
    });

    await check("API responses carry the production security headers", async () => {
      const response = await tlsRequest(apiHost, "/api/v1");
      expect(/max-age=630720000/.test(response.headers["strict-transport-security"] ?? ""), "missing HSTS");
      expect(response.headers["x-content-type-options"] === "nosniff", "missing nosniff");
      expect(response.headers["x-powered-by"] === undefined, "x-powered-by must not be advertised");
      expect(/default-src 'none'/.test(response.headers["content-security-policy"] ?? ""), "missing API CSP");
      expect(/^[0-9a-f-]{36}$/.test(response.headers["x-request-id"] ?? ""), "missing generated request id");
    });

    await check("the API listens on loopback only", async () => {
      let listeners;
      if (process.platform === "win32") {
        const netstat = spawnSync("netstat", ["-ano"], { encoding: "utf8" });
        listeners = netstat.stdout.split(/\r?\n/).filter((line) => line.includes(`:${apiPort}`) && /LISTENING/i.test(line));
      } else {
        const ss = spawnSync("ss", ["-ltn"], { encoding: "utf8" });
        listeners = ss.stdout.split(/\r?\n/).filter((line) => line.includes(`:${apiPort}`));
      }
      expect(listeners.length > 0, `no listener found on port ${apiPort}`);
      expect(listeners.some((line) => line.includes(`127.0.0.1:${apiPort}`)), `listener is not on 127.0.0.1: ${listeners.join(" | ")}`);
      expect(!listeners.some((line) => line.includes(`0.0.0.0:${apiPort}`) || line.includes(`[::]:${apiPort}`)), `listener is public: ${listeners.join(" | ")}`);
    });

    await check("CORS allows the configured origin and rejects others", async () => {
      const allowed = await tlsRequest(apiHost, "/api/v1", { headers: { origin: adminOrigin } });
      expect(allowed.headers["access-control-allow-origin"] === adminOrigin, `allowed origin not echoed: ${JSON.stringify(allowed.headers["access-control-allow-origin"])}`);
      expect(allowed.headers["access-control-allow-credentials"] === "true", "credentials not allowed");

      const denied = await tlsRequest(apiHost, "/api/v1", { headers: { origin: "https://attacker.example" } });
      expect(denied.status === 403, `attacker origin returned ${denied.status}`);
      expect(JSON.parse(denied.body).error?.code === "CORS_ORIGIN_DENIED", denied.body.slice(0, 200));
    });

    await check("login and an authenticated read work through the proxy", async () => {
      const login = await tlsRequest(apiHost, "/api/v1/auth/login", {
        method: "POST",
        headers: { origin: adminOrigin },
        body: { phone, password }
      });
      expect(login.status === 200, `login returned ${login.status}: ${login.body.slice(0, 300)}`);
      accessToken = JSON.parse(login.body).data.accessToken;
      refreshToken = JSON.parse(login.body).data.refreshToken;
      expect(typeof accessToken === "string" && accessToken.length > 20, "no access token issued");
      expect(typeof refreshToken === "string" && refreshToken.length > 20, "no refresh token issued");

      const saccos = await tlsRequest(apiHost, "/api/v1/saccos", {
        headers: { origin: adminOrigin, authorization: `Bearer ${accessToken}` }
      });
      expect(saccos.status === 200, `saccos returned ${saccos.status}: ${saccos.body.slice(0, 300)}`);
      expect(saccos.body.includes("Rehearsal SACCO"), "the fixture tenant is missing from the portfolio");
    });

    await check("refresh rotates the session and issues a new access token", async () => {
      const refreshed = await tlsRequest(apiHost, "/api/v1/auth/refresh", {
        method: "POST",
        headers: { origin: adminOrigin },
        body: { refreshToken }
      });
      expect(refreshed.status === 200, `refresh returned ${refreshed.status}: ${refreshed.body.slice(0, 300)}`);
      const data = JSON.parse(refreshed.body).data;
      expect(typeof data.accessToken === "string" && data.accessToken.length > 20, "refresh did not issue an access token");
      // Access tokens are second-granular JWTs, so only the session secret must change.
      expect(typeof data.refreshToken === "string" && data.refreshToken !== refreshToken, "refresh did not rotate the session secret");
    });

    await check("metrics require the bearer token", async () => {
      const denied = await tlsRequest(apiHost, "/api/v1/metrics");
      expect(denied.status === 401, `metrics without token returned ${denied.status}`);

      const allowed = await tlsRequest(apiHost, "/api/v1/metrics", { headers: { authorization: `Bearer ${prodEnv.METRICS_TOKEN}` } });
      expect(allowed.status === 200, `metrics with token returned ${allowed.status}`);
      expect(allowed.body.includes("matatu_"), "metrics body does not look like the exporter output");
    });

    await check("payment callbacks reject unauthenticated posts on their own budget", async () => {
      const response = await tlsRequest(apiHost, "/api/v1/payments/mpesa/callback", { method: "POST", body: {} });
      expect(response.status === 401, `callback without token returned ${response.status}`);
      expect(response.headers["ratelimit-policy"] === "3000;w=60", `callback budget was ${response.headers["ratelimit-policy"]}`);
    });

    await check("the four apps serve their shells, manifests and service workers", async () => {
      for (const host of Object.values(appHosts)) {
        const shell = await tlsRequest(host, "/");
        expect(shell.status === 200, `${host} returned ${shell.status}`);
        expect(/text\/html/.test(shell.headers["content-type"] ?? ""), `${host} did not serve HTML`);
        expect(/default-src 'self'/.test(shell.headers["content-security-policy"] ?? ""), `${host} is missing the app CSP`);
        expect(/max-age=63072000/.test(shell.headers["strict-transport-security"] ?? ""), `${host} is missing HSTS`);

        const manifest = await tlsRequest(host, "/manifest.webmanifest");
        expect(manifest.status === 200, `${host} manifest returned ${manifest.status}`);
        expect(manifest.headers["cache-control"] === "no-cache", `${host} manifest cache policy ${manifest.headers["cache-control"]}`);

        const worker = await tlsRequest(host, "/sw.js");
        expect(worker.status === 200, `${host} service worker returned ${worker.status}`);

        const deepLink = await tlsRequest(host, "/some/client/route");
        expect(deepLink.status === 200 && /text\/html/.test(deepLink.headers["content-type"] ?? ""), `${host} SPA fallback returned ${deepLink.status}`);
      }
    });

    await check("hashed assets are cached immutably", async () => {
      const assetDir = resolve(root, "release", "admin", "assets");
      const [asset] = await readdir(assetDir);
      expect(Boolean(asset), "no built assets found");
      const response = await tlsRequest(appHosts.admin, `/assets/${asset}`);
      expect(response.status === 200, `asset returned ${response.status}`);
      expect(response.headers["cache-control"] === "public, max-age=31536000, immutable", `asset cache policy ${response.headers["cache-control"]}`);
    });

    await check("the release bundles were built against the production API origin", async () => {
      const assetsDir = resolve(root, "release", "admin", "assets");
      const files = (await readdir(assetsDir)).filter((name) => name.endsWith(".js"));
      const bundle = (await Promise.all(files.map((name) => readFile(join(assetsDir, name), "utf8")))).join("\n");
      expect(bundle.includes(apiOrigin), `admin bundle does not reference ${apiOrigin}`);
    });

    await check("the rate limiter accepts the production proxy topology", async () => {
      await new Promise((wake) => setTimeout(wake, 300));
      const log = apiLog.join("");
      // express-rate-limit refuses to run silently behind trust proxy = true,
      // because a client could then spoof X-Forwarded-For and dodge per-IP
      // limits. Exactly one trusted hop (the bundled Caddy) must be configured.
      expect(!/ERR_ERL_PERMISSIVE_TRUST_PROXY/.test(log), "express-rate-limit rejected the trust proxy setting");
      expect(!/ValidationError/.test(log), `the API logged a validation error: ${log.slice(0, 600)}`);
    });
  } finally {
    if (tlsServer) await new Promise((resolveClose) => tlsServer.close(resolveClose));
    if (apiProcess && apiProcess.exitCode === null) {
      apiProcess.kill();
      await new Promise((resolveExit) => apiProcess.once("exit", resolveExit));
    }
    if (fixturePath) await rm(fixturePath, { force: true });
    try {
      await admin.$queryRawUnsafe(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
        databaseName
      );
      await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${databaseName}"`);
      console.log(`[rehearsal] dropped ${databaseName}`);
    } catch (error) {
      console.error(`[rehearsal] database cleanup failed: ${error instanceof Error ? error.message : error}`);
    }
    await admin.$disconnect();
    if (keep) {
      console.log(`[rehearsal] kept ${tempDir}${apiLog.length > 0 ? " (API log inside api.log)" : ""}`);
      await writeFile(join(tempDir, "api.log"), apiLog.join("")).catch(() => undefined);
    } else {
      await rm(tempDir, { recursive: true, force: true });
    }
  }

  const failed = results.filter((result) => !result.ok);
  console.log(`\n[rehearsal] ${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    console.log(apiLog.slice(-20).join(""));
    process.exit(1);
  }
}

main().catch(async (error) => {
  console.error(`[rehearsal] ${error instanceof Error ? error.stack ?? error.message : error}`);
  process.exit(1);
});
