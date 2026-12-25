const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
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

const needsOpenSsl = {
  skip: spawnSync("openssl", ["version"], { stdio: "ignore" }).status !== 0,
};

function createSelfSignedCert(altName = "DNS:localhost,IP:127.0.0.1") {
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
      `subjectAltName=${altName}`,
    ],
    { stdio: "ignore" }
  );
  const key = fs.readFileSync(keyPath, "utf8");
  const cert = fs.readFileSync(certPath, "utf8");
  fs.rmSync(dir, { recursive: true, force: true });
  return { key, cert };
}

test("parseSystemProxyCandidates keeps the order and ends with a direct connection", () => {
  assert.deepEqual(parseSystemProxyCandidates("DIRECT"), ["direct:"]);
  assert.deepEqual(parseSystemProxyCandidates(""), ["direct:"]);
  assert.deepEqual(parseSystemProxyCandidates("DIRECT;PROXY 127.0.0.1:3213"), [
    "direct:",
    "http://127.0.0.1:3213",
  ]);
  assert.deepEqual(
    parseSystemProxyCandidates("HTTPS proxy.corp:8443; SOCKS5 [::1]:1080;SOCKS 10.0.0.1:1080"),
    ["https://proxy.corp:8443", "socks5://[::1]:1080", "socks4://10.0.0.1:1080", "direct:"]
  );
  assert.deepEqual(parseSystemProxyCandidates("QUIC proxy.corp:443;PROXY"), ["direct:"]);
});

test("withSystemProxyAgent leaves options untouched outside Electron", () => {
  const options = { headers: { Authorization: "Bearer x" } };
  assert.equal(withSystemProxyAgent("wss://api.openai.com/v1/realtime", options), options);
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
        // Paused, or whatever arrives before the pipe is set up is dropped.
        client.pause().removeListener("data", onData);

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

// Dead peers never answer, so the sockets they accepted are closed by hand.
async function listen(t, server) {
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return server.address().port;
}

async function echoServer(t, options) {
  const server = await startEchoWsServer(options);
  t.after(server.close);
  return server.port;
}

async function httpProxy(t) {
  const { server, connectTargets } = startHttpConnectProxy();
  return { port: await listen(t, server), connectTargets };
}

function refusingHttpProxy(t, status) {
  const server = http.createServer();
  server.on("connect", (_req, socket) => socket.end(`HTTP/1.1 ${status} Refused\r\n\r\n`));
  return listen(t, server);
}

function silentServer(t) {
  let dials = 0;
  const server = net.createServer((socket) => {
    dials += 1;
    socket.resume();
  });
  return listen(t, server).then((port) => ({ port, dials: () => dials }));
}

async function closedPort() {
  const server = net.createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const viaProxy = (url, proxyList, deps) => ({
  agent: createSystemProxyAgent(url, { resolveProxy: async () => proxyList, ...deps }),
});

async function connectionError(url, options) {
  const ws = new WebSocket(url, options);
  const [error] = await once(ws, "error");
  return error;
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

test(
  "wss:// goes through an HTTP CONNECT proxy, and the PAC lookup never sees the query",
  needsOpenSsl,
  async (t) => {
    const tlsCert = createSelfSignedCert();
    const port = await echoServer(t, { tlsCert });
    const proxy = await httpProxy(t);
    const url = `wss://localhost:${port}/v1/realtime?key=super-secret-key&token=tok`;
    const lookups = [];
    const agent = createSystemProxyAgent(url, {
      resolveProxy: async (lookupUrl) => {
        lookups.push(lookupUrl);
        return `PROXY 127.0.0.1:${proxy.port}`;
      },
    });
    assert.equal(await roundTripWs(url, { ca: tlsCert.cert, agent }), "echo:ping");
    assert.deepEqual(lookups, [`https://localhost:${port}/v1/realtime`]);
    assert.deepEqual(proxy.connectTargets, [`localhost:${port}`]);
  }
);

test("ws:// goes through an HTTP CONNECT proxy", async (t) => {
  const port = await echoServer(t);
  const proxy = await httpProxy(t);
  const url = `ws://127.0.0.1:${port}/realtime`;
  assert.equal(await roundTripWs(url, viaProxy(url, `PROXY 127.0.0.1:${proxy.port}`)), "echo:ping");
  assert.deepEqual(proxy.connectTargets, [`127.0.0.1:${port}`]);
});

test("an HTTPS proxy is dialed over TLS", needsOpenSsl, async (t) => {
  const tlsCert = createSelfSignedCert();
  const port = await echoServer(t, { tlsCert });
  const { server: plain, connectTargets } = startHttpConnectProxy();
  const server = https.createServer(tlsCert);
  server.on("connect", plain.listeners("connect")[0]);
  const proxyPort = await listen(t, server);
  const url = `wss://localhost:${port}/realtime`;
  const options = { ca: tlsCert.cert, ...viaProxy(url, `HTTPS localhost:${proxyPort}`) };
  assert.equal(await roundTripWs(url, options), "echo:ping");
  assert.deepEqual(connectTargets, [`localhost:${port}`]);
});

test("wss:// connects directly when the system has no proxy", needsOpenSsl, async (t) => {
  const tlsCert = createSelfSignedCert();
  const port = await echoServer(t, { tlsCert });
  for (const host of ["localhost", "127.0.0.1"]) {
    const url = `wss://${host}:${port}/realtime?key=k`;
    const options = { ca: tlsCert.cert, ...viaProxy(url, "DIRECT") };
    assert.equal(await roundTripWs(url, options), "echo:ping");
  }
});

test("a certificate for another host is refused on every route", needsOpenSsl, async (t) => {
  const tlsCert = createSelfSignedCert("DNS:other.example");
  const port = await echoServer(t, { tlsCert });
  const proxy = await httpProxy(t);
  const { server: socks } = startSocks5Proxy();
  const socksPort = await listen(t, socks);
  for (const route of [
    "DIRECT",
    `PROXY 127.0.0.1:${proxy.port}`,
    `SOCKS5 127.0.0.1:${socksPort}`,
  ]) {
    for (const host of ["localhost", "127.0.0.1"]) {
      const url = `wss://${host}:${port}/realtime`;
      const error = await connectionError(url, { ca: tlsCert.cert, ...viaProxy(url, route) });
      assert.equal(error.code, "ERR_TLS_CERT_ALTNAME_INVALID", `${route} ${host}`);
    }
  }
});

test("an untrusted certificate is refused through a proxy", needsOpenSsl, async (t) => {
  const port = await echoServer(t, { tlsCert: createSelfSignedCert() });
  const proxy = await httpProxy(t);
  const url = `wss://localhost:${port}/realtime`;
  const error = await connectionError(url, viaProxy(url, `PROXY 127.0.0.1:${proxy.port}`));
  assert.equal(error.code, "DEPTH_ZERO_SELF_SIGNED_CERT");
});

test(
  "wss:// goes through a SOCKS5 proxy by name, whatever way the reply is split",
  needsOpenSsl,
  async (t) => {
    const tlsCert = createSelfSignedCert();
    const port = await echoServer(t, { tlsCert });
    for (const fragmentReply of [false, true]) {
      const { server, socksRequests } = startSocks5Proxy({ fragmentReply });
      const socksPort = await listen(t, server);
      const url = `wss://localhost:${port}/realtime`;
      const options = { ca: tlsCert.cert, ...viaProxy(url, `SOCKS5 127.0.0.1:${socksPort}`) };
      assert.equal(await roundTripWs(url, options), "echo:ping");
      assert.deepEqual(socksRequests, [{ atyp: 0x03, host: "localhost", port }]);
    }
  }
);

for (const scheme of ["SOCKS5", "PROXY"]) {
  for (const ending of ["timeout", "terminate"]) {
    test(`a ${ending} during TLS through a ${scheme} proxy ends only that connection`, async (t) => {
      const uncaught = [];
      const onUncaught = (error) => uncaught.push(error);
      process.on("uncaughtException", onUncaught);
      t.after(() => process.off("uncaughtException", onUncaught));

      const tunnelled = Promise.withResolvers();
      const proxyClosed = Promise.withResolvers();
      const openTunnel = (client) => {
        client.write(
          scheme === "PROXY"
            ? "HTTP/1.1 200 OK\r\n\r\n"
            : Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
        );
        // The start of TLS, which is never answered.
        client.once("data", tunnelled.resolve);
      };
      const server = net.createServer((client) => {
        client.on("error", () => {}).on("close", proxyClosed.resolve);
        client.once("data", () => {
          if (scheme === "PROXY") return openTunnel(client);
          client.write(Buffer.from([5, 0]));
          client.once("data", () => openTunnel(client));
        });
      });
      const port = await listen(t, server);
      const url = "wss://127.0.0.1:9/test";
      const ws = new WebSocket(url, {
        agent: createSystemProxyAgent(url, {
          resolveProxy: async () => `${scheme} 127.0.0.1:${port}`,
          candidateTimeoutMs: ending === "timeout" ? 300 : 10_000,
        }),
      });
      ws.on("error", () => {});
      const closed = new Promise((resolve) => ws.on("close", resolve));
      await tunnelled.promise;
      if (ending === "terminate") ws.terminate();
      await Promise.all([closed, proxyClosed.promise]);
      await new Promise(setImmediate);
      assert.deepEqual(uncaught, []);
    });
  }
}

test("a plain SOCKS entry is spoken to as SOCKS4a", async (t) => {
  const port = await echoServer(t);
  const requests = [];
  const server = net.createServer((client) => {
    client.once("data", (request) => {
      requests.push(request);
      const upstream = net.connect(request.readUInt16BE(2), "127.0.0.1", () => {
        client.write(Buffer.from([0, 0x5a, 0, 0, 0, 0, 0, 0]));
        upstream.pipe(client).pipe(upstream);
      });
      upstream.on("error", () => client.destroy());
    });
  });
  const socksPort = await listen(t, server);
  const url = `ws://localhost:${port}/realtime`;
  assert.equal(await roundTripWs(url, viaProxy(url, `SOCKS 127.0.0.1:${socksPort}`)), "echo:ping");
  assert.deepEqual(
    [...requests[0]],
    [4, 1, port >> 8, port & 0xff, 0, 0, 0, 1, 0, ...Buffer.from("localhost"), 0]
  );
});

test("bytes that arrive with the SOCKS5 reply reach the WebSocket", async (t) => {
  const server = net.createServer((client) => {
    client.once("data", () => {
      client.write(Buffer.from([0x05, 0x00]));
      client.once("data", () => {
        const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]);
        const response = "HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n";
        client.write(Buffer.concat([reply, Buffer.from(response)]));
      });
    });
  });
  const url = "ws://127.0.0.1:9/test";
  const ws = new WebSocket(url, viaProxy(url, `SOCKS5 127.0.0.1:${await listen(t, server)}`));
  ws.on("error", () => {});
  const [, response] = await once(ws, "unexpected-response");
  ws.terminate();
  assert.equal(response.statusCode, 426);
});

test("SOCKS refusals, sign-in demands and early closes are reported", async (t) => {
  const url = `ws://127.0.0.1:${await closedPort()}/test`;
  const failWith = async (scheme, server) =>
    connectionError(url, viaProxy(url, `${scheme} 127.0.0.1:${await listen(t, server)}`));

  const unreachable = await failWith("SOCKS5", startSocks5Proxy({ replyCode: 0x04 }).server);
  assert.equal(unreachable.code, "EHOSTUNREACH");

  const auth = await failWith("SOCKS5", startSocks5Proxy({ authMethod: 0x02 }).server);
  assert.match(auth.message, /authentication/);
  assert.equal(auth.code, "PROXY_FAILED");
  assert.equal(auth.messageKey, "providerErrors.proxyFailed");

  const socks4 = await failWith(
    "SOCKS",
    net.createServer((c) => c.once("data", () => c.write(Buffer.from([0, 0x5b, 0, 0, 0, 0, 0, 0]))))
  );
  assert.equal(socks4.code, "PROXY_FAILED");

  for (const reply of [[], [0x05]]) {
    const early = await failWith(
      "SOCKS5",
      net.createServer((c) => c.once("data", () => c.end(Buffer.from(reply))))
    );
    assert.equal(early.code, "ECONNRESET");
    assert.match(early.message, /SOCKS proxy closed/);
  }
});

test("a proxied socket outlives the time allowed for connecting", async (t) => {
  const port = await echoServer(t);
  const proxy = await httpProxy(t);
  const { server: socks } = startSocks5Proxy();
  const socksPort = await listen(t, socks);
  const url = `ws://127.0.0.1:${port}/realtime`;
  for (const route of [`PROXY 127.0.0.1:${proxy.port}`, `SOCKS5 127.0.0.1:${socksPort}`]) {
    const ws = new WebSocket(url, viaProxy(url, `${route};DIRECT`, { candidateTimeoutMs: 100 }));
    await once(ws, "open");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(ws.readyState, WebSocket.OPEN, route);
    ws.send("ping");
    const [message] = await once(ws, "message");
    assert.equal(message.toString(), "echo:ping");
    ws.terminate();
  }
  assert.equal(proxy.connectTargets.length, 1);
});

test("a proxy that wants a sign-in is bypassed even when the system lists no direct route", async (t) => {
  const port = await echoServer(t);
  const proxyPort = await refusingHttpProxy(t, 407);
  const url = `ws://127.0.0.1:${port}/realtime`;
  assert.equal(await roundTripWs(url, viaProxy(url, `PROXY 127.0.0.1:${proxyPort}`)), "echo:ping");
});

test("when nothing connects, the proxy's refusal is reported rather than the direct failure", async (t) => {
  const url = `ws://127.0.0.1:${await closedPort()}/realtime`;
  for (const status of [407, 502]) {
    const proxyPort = await refusingHttpProxy(t, status);
    const error = await connectionError(url, viaProxy(url, `PROXY 127.0.0.1:${proxyPort}`));
    assert.equal(error.code, "PROXY_FAILED");
    assert.equal(error.status, status);
    assert.equal(error.messageKey, "providerErrors.proxyFailed");
  }
});

test("a silent proxy is given up once, then tried last", async (t) => {
  const port = await echoServer(t);
  const proxy = await silentServer(t);
  const url = `ws://127.0.0.1:${port}/realtime`;
  const options = () =>
    viaProxy(url, `PROXY 127.0.0.1:${proxy.port};DIRECT`, { candidateTimeoutMs: 60 });
  assert.equal(await roundTripWs(url, options()), "echo:ping");
  assert.equal(await roundTripWs(url, options()), "echo:ping");
  assert.equal(proxy.dials(), 1);
});

test("a route that dies during TLS falls through to the next one", needsOpenSsl, async (t) => {
  const tlsCert = createSelfSignedCert();
  const port = await echoServer(t, { tlsCert });
  const working = await httpProxy(t);
  const broken = http.createServer();
  broken.on("connect", (_req, socket) => {
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    socket.once("data", () => socket.destroy());
  });
  const brokenPort = await listen(t, broken);
  const url = `wss://localhost:${port}/realtime`;
  const proxyList = `PROXY 127.0.0.1:${brokenPort};PROXY 127.0.0.1:${working.port}`;
  const options = { ca: tlsCert.cert, ...viaProxy(url, proxyList) };
  assert.equal(await roundTripWs(url, options), "echo:ping");
  assert.equal(working.connectTargets.length, 1);
});

test("a direct route listed first falls through to the proxy", async (t) => {
  const port = await echoServer(t);
  const upstream = http.createServer();
  upstream.on("connect", (_req, client) => {
    const socket = net.connect(port, "127.0.0.1", () => {
      client.write("HTTP/1.1 200 OK\r\n\r\n");
      socket.pipe(client).pipe(socket);
    });
    socket.on("error", () => client.destroy());
  });
  const proxyPort = await listen(t, upstream);
  const url = `ws://127.0.0.1:${await closedPort()}/realtime`;
  const options = viaProxy(url, `DIRECT;PROXY 127.0.0.1:${proxyPort}`);
  assert.equal(await roundTripWs(url, options), "echo:ping");
});

test("a proxy lookup that fails or hangs connects directly", async (t) => {
  const url = `ws://127.0.0.1:${await echoServer(t)}/realtime`;
  for (const resolveProxy of [
    async () => {
      throw new Error("PAC error");
    },
    () => new Promise(() => {}),
  ]) {
    const options = viaProxy(url, "", { resolveProxy, lookupTimeoutMs: 60 });
    assert.equal(await roundTripWs(url, options), "echo:ping");
  }
});

test("ws.terminate() closes the socket to a silent proxy", async (t) => {
  for (const scheme of ["PROXY", "SOCKS5", "SOCKS"]) {
    const server = net.createServer((socket) => socket.resume());
    const port = await listen(t, server);
    const url = "ws://127.0.0.1:9/realtime";
    const ws = new WebSocket(url, viaProxy(url, `${scheme} 127.0.0.1:${port}`));
    ws.on("error", () => {});
    const [proxySocket] = await once(server, "connection");
    const closed = once(proxySocket, "close", { signal: AbortSignal.timeout(2000) });
    ws.terminate();
    await closed;
  }
});
