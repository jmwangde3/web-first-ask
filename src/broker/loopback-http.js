import http from "node:http";

// The broker is an authenticated local IPC service, not a web origin.
// Connect only to IPv4 loopback, with no proxy, redirects or Fetch port filter.
export function requestLoopback(record, method, route, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { "x-wfa-token": record.token };
    if (payload !== undefined) {
      headers["content-type"] = "application/json";
      headers["content-length"] = Buffer.byteLength(payload);
    }
    const req = http.request({
      hostname: "127.0.0.1",
      family: 4,
      port: record.port,
      method,
      path: route,
      headers,
      agent: false,
      signal: AbortSignal.timeout(timeoutMs),
    }, res => {
      const chunks = [];
      res.on("data", chunk => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        let json;
        try { json = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))); }
        catch { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on("error", reject);
    req.end(payload);
  });
}
