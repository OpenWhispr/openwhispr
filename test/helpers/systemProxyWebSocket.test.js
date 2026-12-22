const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { once } = require("node:events");
const { WebSocket, WebSocketServer } = require("ws");
const {
  createSystemProxyAgent,
  parseSystemProxyCandidates,
  withSystemProxyAgent,
} = require("../../src/helpers/systemProxyWebSocket");

function createSelfSignedCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ws-proxy-tls-"));
  const keyPath = path.join(dir, "key.pem");
  const certPath = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      keyPath,
      "-out",
      certPath,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
    ],
    { stdio: "ignore" }
  );
  const key = fs.readFileSync(keyPath, "utf8");
  const cert = fs.readFileSync(certPath, "utf8");
  fs.rmSync(dir, { recursive: true, force: true });
  return { key, cert };
}

test("parseSystemProxyCandidates parses valid PAC entries and rejects malformed ones", () => {
  assert.deepEqual(parseSystemProxyCandidates("DIRECT"), [{ type: "direct" }]);
  assert.deepEqual(parseSystemProxyCandidates(""), [{ type: "direct" }]);
  assert.deepEqual(parseSystemProxyCandidates(null), [{ type: "direct" }]);

  assert.deepEqual(parseSystemProxyCandidates("PROXY 127.0.0.1:3213; DIRECT"), [
    { type: "http", url: "http://127.0.0.1:3213/" },
    { type: "direct" },
  ]);

  assert.deepEqual(
    parseSystemProxyCandidates("HTTPS proxy.corp.local:8443; SOCKS5 127.0.0.1:3214; DIRECT"),
    [
      { type: "https", url: "https://proxy.corp.local:8443/" },
      { type: "socks5", host: "127.0.0.1", port: 3214 },
      { type: "direct" },
    ]
  );

  assert.deepEqual(parseSystemProxyCandidates("SOCKS [::1]:1080; SOCKS5 127.0.0.1"), [
    { type: "socks5", host: "::1", port: 1080 },
    { type: "socks5", host: "127.0.0.1", port: 1080 },
  ]);

  // Embedded credentials, port 0, query/hash, or unknown schemes are ignored.
  assert.deepEqual(
    parseSystemProxyCandidates(
      "PROXY user:pass@127.0.0.1:8080; PROXY 127.0.0.1:0; PROXY 127.0.0.1:8080?x=1; SOCKS5 127.0.0.1:1080#a; SOCKS4 1.2.3.4:1080"
    ),
    [{ type: "direct" }]
  );
});

test("withSystemProxyAgent leaves options untouched when outside Electron or when an agent is already set", () => {
  const existingAgent = new http.Agent();
  const opts = { headers: { Authorization: "Bearer x" }, agent: existingAgent };
  assert.equal(withSystemProxyAgent("wss://api.openai.com/v1/realtime", opts), opts);

  const plainOpts = { headers: { Authorization: "Bearer x" } };
  assert.equal(withSystemProxyAgent("wss://api.openai.com/v1/realtime", plainOpts), plainOpts);
  assert.equal(withSystemProxyAgent("wss://api.openai.com/v1/realtime"), undefined);
});

async function startEchoWsServer({ tlsCert } = {}) {
  if (tlsCert) {
    const httpsServer = https.createServer({ key: tlsCert.key, cert: tlsCert.cert });
    const wss = new WebSocketServer({ server: httpsServer });
    wss.on("connection", (ws) => {
      ws.on("message", (data) => ws.send(`echo:${data.toString()}`));
    });
    httpsServer.listen(0, "127.0.0.1");
    await once(httpsServer, "listening");
    return {
      port: httpsServer.address().port,
      close: async () => {
        for (const c of wss.clients) c.terminate();
        await new Promise((resolve) => wss.close(resolve));
        await new Promise((resolve) => httpsServer.close(resolve));
      },
    };
  }
  const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(wss, "listening");
  wss.on("connection", (ws) => {
    ws.on("message", (data) => ws.send(`echo:${data.toString()}`));
  });
  return {
    port: wss.address().port,
    close: async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise((resolve) => wss.close(resolve));
    },
  };
}

function startHttpConnectProxy() {
  const connectTargets = [];
  const server = http.createServer();
  server.on("connect", (req, clientSocket, head) => {
    connectTargets.push(req.url);
    const [host, portStr] = req.url.split(":");
    const upstream = net.connect(Number(portStr), host, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
  });
  return { server, connectTargets };
}

function startSocks5Proxy({ fragmentReply = false, authMethod = 0x00, replyCode = 0x00 } = {}) {
  const socksRequests = [];
  const server = net.createServer((client) => {
    let stage = "greeting";
    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === "greeting") {
        if (buf.length < 3) return;
        const nMethods = buf[1];
        if (buf.length < 2 + nMethods) return;
        buf = buf.subarray(2 + nMethods);
        stage = "request";
        client.write(Buffer.from([0x05, authMethod]));
        if (authMethod !== 0x00) {
          client.end();
          return;
        }
      }
      if (stage === "request") {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host;
        let portOffset;
        if (atyp === 0x01) {
          if (buf.length < 10) return;
          host = `${buf[4]}.${buf[5]}.${buf[6]}.${buf[7]}`;
          portOffset = 8;
        } else if (atyp === 0x03) {
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.subarray(5, 5 + len).toString("utf8");
          portOffset = 5 + len;
        } else {
          client.destroy();
          return;
        }
        const port = buf.readUInt16BE(portOffset);
        const rest = buf.subarray(portOffset + 2);
        socksRequests.push({ atyp, host, port });
        client.removeListener("data", onData);

        if (replyCode !== 0x00) {
          client.write(Buffer.from([0x05, replyCode, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
          client.end();
          return;
        }

        const dialHost = host === "localhost" ? "127.0.0.1" : host;
        const upstream = net.connect(port, dialHost, () => {
          const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
          if (fragmentReply) {
            let offset = 0;
            const drip = () => {
              if (offset < reply.length) {
                client.write(reply.subarray(offset, offset + 1));
                offset += 1;
                setTimeout(drip, 1);
              } else {
                if (rest.length > 0) upstream.write(rest);
                upstream.pipe(client);
                client.pipe(upstream);
              }
            };
            drip();
          } else {
            client.write(reply);
            if (rest.length > 0) upstream.write(rest);
            upstream.pipe(client);
            client.pipe(upstream);
          }
        });
        upstream.on("error", () => client.destroy());
        client.on("error", () => upstream.destroy());
      }
    };
    client.on("data", onData);
  });
  return { server, socksRequests };
}

async function roundTripWs(wsUrl, options) {
  const ws = new WebSocket(wsUrl, options);
  try {
    await once(ws, "open");
    const reply = once(ws, "message");
    ws.send("ping");
    const [msg] = await reply;
    return msg.toString();
  } finally {
    ws.terminate();
  }
}

test("resolveProxy strips query-string secrets and routes ws:// + wss:// through HTTP CONNECT proxy", async (t) => {
  const tlsCert = createSelfSignedCert();
  const wssServer = await startEchoWsServer({ tlsCert });
  t.after(() => wssServer.close());

  const { server: proxyServer, connectTargets } = startHttpConnectProxy();
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(() => new Promise((resolve) => proxyServer.close(resolve)));

  const proxyPort = proxyServer.address().port;
  const targetUrl = `wss://localhost:${wssServer.port}/v1/realtime?key=super-secret-key&token=tok`;
  const lookupUrls = [];
  const wsOptions = withSystemProxyAgent(
    targetUrl,
    { ca: tlsCert.cert },
    {
      resolveProxy: async (url) => {
        lookupUrls.push(url);
        return `PROXY 127.0.0.1:${proxyPort}`;
      },
    }
  );

  const reply = await roundTripWs(targetUrl, wsOptions);
  assert.equal(reply, "echo:ping");
  assert.equal(lookupUrls[0], `https://localhost:${wssServer.port}/v1/realtime`);
  assert.equal(lookupUrls[0].includes("super-secret-key"), false);
  assert.deepEqual(connectTargets, [`localhost:${wssServer.port}`]);
});

test("wss:// connects through SOCKS5 proxy using ATYP=0x03 domain name and handles fragmented replies", async (t) => {
  const tlsCert = createSelfSignedCert();
  const wssServer = await startEchoWsServer({ tlsCert });
  t.after(() => wssServer.close());

  const { server: socksServer, socksRequests } = startSocks5Proxy({ fragmentReply: true });
  socksServer.listen(0, "127.0.0.1");
  await once(socksServer, "listening");
  t.after(() => new Promise((resolve) => socksServer.close(resolve)));

  const socksPort = socksServer.address().port;
  const targetUrl = `wss://localhost:${wssServer.port}/realtime`;
  const wsOptions = withSystemProxyAgent(
    targetUrl,
    { ca: tlsCert.cert },
    {
      resolveProxy: async () => `SOCKS5 127.0.0.1:${socksPort}`,
    }
  );

  const reply = await roundTripWs(targetUrl, wsOptions);
  assert.equal(reply, "echo:ping");
  assert.deepEqual(socksRequests, [{ atyp: 0x03, host: "localhost", port: wssServer.port }]);
});

test("SOCKS5 preserves coalesced remainder bytes arriving in the same TCP segment as the CONNECT reply", async (t) => {
  const server = net.createServer((client) => {
    client.once("data", () => {
      client.write(Buffer.from([0x05, 0x00]));
      client.once("data", () => {
        // Coalesce the 10-byte SOCKS5 reply with an immediate HTTP 426 response in one write.
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
        const httpResp = Buffer.from(
          "HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        client.write(Buffer.concat([reply, httpResp]));
      });
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const targetUrl = "ws://127.0.0.1:9/test";
  const ws = new WebSocket(
    targetUrl,
    withSystemProxyAgent(targetUrl, undefined, {
      resolveProxy: async () => `SOCKS5 127.0.0.1:${server.address().port}`,
    })
  );

  const [statusCode] = await new Promise((resolve, reject) => {
    ws.once("unexpected-response", (_req, res) => resolve([res.statusCode]));
    ws.once("error", reject);
  });
  ws.terminate();
  assert.equal(statusCode, 426);
});

test("SOCKS5 maps RFC 1928 reply errors and auth rejections cleanly", async (t) => {
  const { server: refusedServer } = startSocks5Proxy({ replyCode: 0x05 });
  refusedServer.listen(0, "127.0.0.1");
  await once(refusedServer, "listening");
  t.after(() => new Promise((resolve) => refusedServer.close(resolve)));

  const ws1 = new WebSocket("ws://127.0.0.1:9/test", {
    agent: createSystemProxyAgent("ws://127.0.0.1:9/test", {
      resolveProxy: async () => `SOCKS5 127.0.0.1:${refusedServer.address().port}`,
    }),
  });
  const [err1] = await once(ws1, "error");
  assert.equal(err1.code, "ECONNREFUSED");

  const { server: authServer } = startSocks5Proxy({ authMethod: 0x02 });
  authServer.listen(0, "127.0.0.1");
  await once(authServer, "listening");
  t.after(() => new Promise((resolve) => authServer.close(resolve)));

  const ws2 = new WebSocket("ws://127.0.0.1:9/test", {
    agent: createSystemProxyAgent("ws://127.0.0.1:9/test", {
      resolveProxy: async () => `SOCKS5 127.0.0.1:${authServer.address().port}`,
    }),
  });
  const [err2] = await once(ws2, "error");
  assert.match(err2.message, /authentication/i);
});

test("WebSocket falls back to DIRECT when first proxy stalls (per-candidate timeout) or resolveProxy fails", async (t) => {
  const wsServer = await startEchoWsServer();
  t.after(() => wsServer.close());

  // Accept TCP and intentionally never reply to simulate a blackholed VPN proxy.
  const hangingSockets = [];
  const stalledProxy = net.createServer((socket) => {
    hangingSockets.push(socket);
  });
  stalledProxy.listen(0, "127.0.0.1");
  await once(stalledProxy, "listening");
  t.after(async () => {
    for (const s of hangingSockets) s.destroy();
    await new Promise((resolve) => stalledProxy.close(resolve));
  });

  const targetUrl = `ws://127.0.0.1:${wsServer.port}/realtime`;
  const reply1 = await roundTripWs(targetUrl, {
    agent: createSystemProxyAgent(targetUrl, {
      resolveProxy: async () => `PROXY 127.0.0.1:${stalledProxy.address().port}; DIRECT`,
      candidateTimeoutMs: 60,
    }),
  });
  assert.equal(reply1, "echo:ping");

  // resolveProxy throwing also falls back cleanly to DIRECT.
  const reply2 = await roundTripWs(targetUrl, {
    agent: createSystemProxyAgent(targetUrl, {
      resolveProxy: async () => {
        throw new Error("PAC error");
      },
    }),
  });
  assert.equal(reply2, "echo:ping");
});

test("ws.terminate() mid-dial aborts a stalled proxy socket immediately", async (t) => {
  let proxySocketClosed;
  const closedPromise = new Promise((resolve) => {
    proxySocketClosed = resolve;
  });
  const serverSockets = [];
  const proxyServer = net.createServer((socket) => {
    serverSockets.push(socket);
    // Drain incoming client bytes so the server socket observes FIN/close cleanly.
    socket.resume();
    socket.on("close", () => proxySocketClosed(true));
  });
  proxyServer.listen(0, "127.0.0.1");
  await once(proxyServer, "listening");
  t.after(async () => {
    for (const s of serverSockets) s.destroy();
    await new Promise((resolve) => proxyServer.close(resolve));
  });

  const targetUrl = "ws://127.0.0.1:9/realtime";
  const ws = new WebSocket(targetUrl, {
    agent: createSystemProxyAgent(targetUrl, {
      resolveProxy: async () => `SOCKS5 127.0.0.1:${proxyServer.address().port}`,
    }),
  });
  ws.on("error", () => {});

  // Give the TCP connection to the stalled SOCKS5 proxy a moment to establish, then terminate.
  await new Promise((resolve) => setTimeout(resolve, 30));
  ws.terminate();

  const closed = await Promise.race([
    closedPromise,
    new Promise((resolve) => setTimeout(() => resolve(false), 1000)),
  ]);
  assert.equal(closed, true);
});

test("HTTP CONNECT non-200 preserves status code on PROXY_FAILED error", async (t) => {
  for (const status of [407, 502]) {
    const proxyServer = http.createServer();
    proxyServer.on("connect", (_req, clientSocket) => {
      clientSocket.write(`HTTP/1.1 ${status} Proxy Error\r\n\r\n`);
      clientSocket.end();
    });
    proxyServer.listen(0, "127.0.0.1");
    await once(proxyServer, "listening");
    t.after(() => new Promise((resolve) => proxyServer.close(resolve)));

    const ws = new WebSocket("ws://127.0.0.1:1/realtime", {
      agent: createSystemProxyAgent("ws://127.0.0.1:1/realtime", {
        resolveProxy: async () => `PROXY 127.0.0.1:${proxyServer.address().port}`,
      }),
    });
    const [err] = await once(ws, "error");
    assert.equal(err.code, "PROXY_FAILED");
    assert.equal(err.status, status);
  }
});
