const crypto = require("crypto");
const https = require("https");

function requestJson(method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.sharkexchange.in",
        path,
        method,
        headers,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          let parsed = data;
          try {
            parsed = data ? JSON.parse(data) : null;
          } catch {
            parsed = data;
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      }
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

class SharkClient {
  constructor(apiKey, apiSecret) {
    this.apiKey = apiKey;
    this.apiSecret = apiSecret;
  }

  sign(payload) {
    return crypto.createHmac("sha256", this.apiSecret).update(payload).digest("hex");
  }

  get(path, params = {}) {
    const query = Object.entries({ ...params, timestamp: Date.now().toString() })
      .map(([key, value]) => `${key}=${value}`)
      .join("&");
    return requestJson("GET", `${path}?${query}`, {
      "api-key": this.apiKey,
      signature: this.sign(query),
      Accept: "application/json",
    });
  }

  post(path, params = {}, signed = true) {
    return this.send("POST", path, params, signed);
  }

  delete(path, params = {}) {
    return this.send("DELETE", path, params, true);
  }

  send(method, path, params, signed) {
    const body = JSON.stringify(signed ? { ...params, timestamp: Date.now().toString() } : params);
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body),
    };
    if (signed) {
      headers["api-key"] = this.apiKey;
      headers.signature = this.sign(body);
    }
    return requestJson(method, path, headers, body);
  }
}

function sharkError(response) {
  if (!response || response.status < 400) return null;
  const body = response.body;
  if (body && typeof body === "object") return body.details || body.message || `Shark returned ${response.status}`;
  return `Shark returned ${response.status}`;
}

// Shark rejecting the account itself (unknown user, bad/revoked API key, bad signature). The bot
// cannot trade such an account at all, unlike network errors or order rejections.
const CREDENTIAL_PATTERNS = [
  /unable to find user/,
  /invalid api[ -]?key/,
  /api[ -]?key not found/,
  /invalid signature/,
  /unauthori[sz]ed/,
  /forbidden/,
];

function isCredentialError(message, status) {
  if (Number(status) === 401 || Number(status) === 403) return true;
  if (message == null) return false;
  const text = String(message).toLowerCase();
  return CREDENTIAL_PATTERNS.some((pattern) => pattern.test(text));
}

// Disconnect may delete an account without closing its positions only when Shark rejects the
// credentials: nothing can be closed with them anyway. Any other flatten error keeps the account.
function disconnectOnFlattenError(error) {
  return isCredentialError(error?.message, error?.status);
}

module.exports = { SharkClient, sharkError, requestJson, isCredentialError, disconnectOnFlattenError };
