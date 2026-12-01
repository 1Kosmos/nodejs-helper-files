const http = require("http");
const https = require("https");

// Idle pooled sockets are closed after this, or earlier when the server sends a
// Keep-Alive: timeout=N hint (Node closes at N - 1s). Without it the hint is ignored.
const IDLE_SOCKET_TIMEOUT_MS = 30000;

const httpAgent = new http.Agent({ keepAlive: true, timeout: IDLE_SOCKET_TIMEOUT_MS });
const httpsAgent = new https.Agent({ keepAlive: true, timeout: IDLE_SOCKET_TIMEOUT_MS });

const keepAliveAgent = (_parsedURL) =>
  _parsedURL.protocol == "http:" ? httpAgent : httpsAgent;

module.exports = keepAliveAgent;
