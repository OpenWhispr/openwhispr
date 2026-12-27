const net = require("node:net");
const tls = require("node:tls");
const { HttpsProxyAgent } = require("https-proxy-agent");

/**
 * Opens `options.host:options.port` through an HTTP(S) proxy with CONNECT. `options.signal`
 * ends the dial, and stays with the socket for its whole life: abort it only to close it.
 */
function connectThroughHttpProxy(req, proxyUrl, options, headers) {
  const { host, ca, signal, rejectUnauthorized } = options;
  const proxyAgent = new HttpsProxyAgent(proxyUrl, { ca, headers, signal, rejectUnauthorized });
  proxyAgent.once("proxyConnect", ({ statusCode }) => {
    // Reject before the agent installs its failed-CONNECT replay on req.
    if (statusCode !== 200)
      throw Object.assign(new Error(`Proxy CONNECT failed (${statusCode})`), {
        code: "PROXY_FAILED",
        status: statusCode,
      });
  });
  return proxyAgent.connect(req, {
    ...options,
    // https-proxy-agent drops the target host before the TLS upgrade, so without
    // these an IP-literal target is verified against the proxy's hostname.
    ...(net.isIP(host) ? {} : { servername: host }),
    checkServerIdentity: (_host, cert) => tls.checkServerIdentity(host, cert),
  });
}

module.exports = { connectThroughHttpProxy };
