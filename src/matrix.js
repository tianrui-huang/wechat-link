// Thin HTTP clients for Beeper's login API and the Matrix client-server API.

export class HttpError extends Error {
  constructor(status, body, where) {
    super(`${where}: HTTP ${status} ${typeof body === "string" ? body.slice(0, 200) : JSON.stringify(body).slice(0, 200)}`);
    this.status = status;
    this.body = body;
  }
}

async function call(url, { method = "GET", token, body, signal, stats } = {}, where) {
  const t = Date.now();
  try {
    return await call1(url, { method, token, body, signal }, where);
  } finally {
    if (stats) {
      stats.matrix_requests = (stats.matrix_requests || 0) + 1;
      stats.matrix_ms = (stats.matrix_ms || 0) + (Date.now() - t);
    }
  }
}

async function call1(url, { method = "GET", token, body, signal } = {}, where) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = text;
  }
  if (!res.ok) throw new HttpError(res.status, data, where);
  return data;
}

export function endpoints(env) {
  const domain = env.BEEPER_DOMAIN || "beeper.com";
  return {
    api: (env.BEEPER_API_URL || `https://api.${domain}`).replace(/\/$/, ""),
    hs: (env.HOMESERVER_URL || `https://matrix.${domain}`).replace(/\/$/, ""),
  };
}

// Beeper's email-code login. This is the same (private, undocumented) flow that
// Beeper's own open-source command-line tool `bbctl` uses; it may change.
const BEEPER_LOGIN_AUTH = "BEEPER-PRIVATE-API-PLEASE-DONT-USE";

export class BeeperLoginApi {
  constructor(base, appType = "bbctl") {
    this.base = base;
    this.appType = appType;
  }
  start() {
    return call(`${this.base}/user/login`, { method: "POST", token: BEEPER_LOGIN_AUTH, body: {} }, "beeper login start");
  }
  sendEmail(request, email) {
    return call(
      `${this.base}/user/login/email`,
      { method: "POST", token: BEEPER_LOGIN_AUTH, body: { request, email, appType: this.appType, onlyExistingAccounts: true } },
      "beeper login email",
    );
  }
  sendCode(request, code) {
    return call(
      `${this.base}/user/login/response`,
      { method: "POST", token: BEEPER_LOGIN_AUTH, body: { request, response: code, appType: this.appType, onlyExistingAccounts: true } },
      "beeper login code",
    );
  }
}

export class MatrixClient {
  constructor(base, token, stats) {
    this.base = base;
    this.token = token;
    this.stats = stats;
  }
  url(path, query) {
    const q = query
      ? "?" +
        Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== null)
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(typeof v === "object" ? JSON.stringify(v) : v)}`)
          .join("&")
      : "";
    return `${this.base}/_matrix/client/v3${path}${q}`;
  }
  get(path, query, { signal } = {}) {
    return call(this.url(path, query), { token: this.token, signal, stats: this.stats }, `GET ${path}`);
  }
  post(path, body, query) {
    return call(this.url(path, query), { method: "POST", token: this.token, body, stats: this.stats }, `POST ${path}`);
  }
  put(path, body) {
    return call(this.url(path), { method: "PUT", token: this.token, body, stats: this.stats }, `PUT ${path}`);
  }
  txnId() {
    return `mcp${Date.now().toString(36)}${[...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  // Download an mxc:// file (authenticated media first, then the legacy path).
  async download(mxc, maxBytes) {
    const m = /^mxc:\/\/([^/]+)\/([^/?#]+)$/.exec(String(mxc || ""));
    if (!m) throw new Error("bad media address");
    const paths = [`/_matrix/client/v1/media/download/${m[1]}/${m[2]}`, `/_matrix/media/v3/download/${m[1]}/${m[2]}`];
    let last;
    for (const path of paths) {
      const res = await fetch(this.base + path, { headers: { Authorization: `Bearer ${this.token}` } });
      if (!res.ok) {
        last = new HttpError(res.status, await res.text(), `download ${path}`);
        if (res.status === 404 || res.status === 400 || res.status === 405) continue;
        throw last;
      }
      const len = Number(res.headers.get("Content-Length") || 0);
      if (maxBytes && len > maxBytes) throw Object.assign(new Error("file too large"), { tooLarge: true, size: len });
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (maxBytes && bytes.length > maxBytes) throw Object.assign(new Error("file too large"), { tooLarge: true, size: bytes.length });
      return { bytes, contentType: (res.headers.get("Content-Type") || "").split(";")[0].trim() };
    }
    throw last;
  }
  async upload(bytes, contentType, filename) {
    const url = `${this.base}/_matrix/media/v3/upload${filename ? `?filename=${encodeURIComponent(filename)}` : ""}`;
    const res = await fetch(url, { method: "POST", headers: { Authorization: `Bearer ${this.token}`, "Content-Type": contentType }, body: bytes });
    const text = await res.text();
    if (!res.ok) throw new HttpError(res.status, text, "upload");
    const uri = JSON.parse(text).content_uri;
    if (!uri) throw new Error("upload returned no content_uri");
    return uri;
  }
  login(body) {
    return call(this.url("/login"), { method: "POST", body }, "matrix login");
  }
  async accountData(userId, type) {
    try {
      return await this.get(`/user/${encodeURIComponent(userId)}/account_data/${encodeURIComponent(type)}`);
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }
}
