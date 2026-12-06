import http from "node:http";
import https from "node:https";
import type { NextApiRequest, NextApiResponse } from "next";

const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";
const IMPORT_ENDPOINT_PATH = "/api/datasets/import";
const METHOD_NOT_ALLOWED_STATUS = 405;
const BAD_GATEWAY_STATUS = 502;
const NO_SOCKET_TIMEOUT_MS = 0;

const UPSTREAM_REQUEST_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

const UPSTREAM_RESPONSE_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const BACKEND_URL = (
  process.env.TICKLAB_BACKEND_URL ?? DEFAULT_BACKEND_URL
).replace(/\/+$/, "");

// Why: Pages API routes bypass App Router external rewrite body cloning
// (`clonableBody.cloneBodyStream()`), letting us pipe multi-GB uploads to FastAPI
// with native Node.js TCP backpressure (~64 KiB buffer) and zero RAM buildup.
export const config = {
  api: {
    bodyParser: false,
    responseLimit: false,
    externalResolver: true,
  },
};

function buildForwardRequestHeaders(
  req: NextApiRequest,
  targetHost: string,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined || UPSTREAM_REQUEST_HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      continue;
    }
    headers[key] = value;
  }
  headers.host = targetHost;
  return headers;
}

function buildForwardResponseHeaders(
  upstreamHeaders: http.IncomingHttpHeaders,
): http.OutgoingHttpHeaders {
  const headers: http.OutgoingHttpHeaders = {};
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined || UPSTREAM_RESPONSE_HOP_BY_HOP_HEADERS.has(key.toLowerCase())) {
      continue;
    }
    headers[key] = value;
  }
  return headers;
}

function buildTargetUrl(rawReqUrl: string | undefined): URL {
  const targetUrl = new URL(IMPORT_ENDPOINT_PATH, BACKEND_URL);
  if (rawReqUrl) {
    const queryIdx = rawReqUrl.indexOf("?");
    if (queryIdx !== -1) {
      targetUrl.search = rawReqUrl.slice(queryIdx);
    }
  }
  return targetUrl;
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(METHOD_NOT_ALLOWED_STATUS).json({ detail: "Method not allowed." });
    return;
  }

  const targetUrl = buildTargetUrl(req.url);
  const transport = targetUrl.protocol === "https:" ? https : http;
  const forwardHeaders = buildForwardRequestHeaders(req, targetUrl.host);

  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      resolve();
    };

    const upstreamReq = transport.request(targetUrl, {
      method: "POST",
      headers: forwardHeaders,
    });
    upstreamReq.setTimeout(NO_SOCKET_TIMEOUT_MS);

    const abortUpstream = () => {
      req.unpipe(upstreamReq);
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
      finish();
    };

    const handleProxyFailure = (detail: string) => {
      req.unpipe(upstreamReq);
      if (!res.headersSent && !res.destroyed) {
        res.status(BAD_GATEWAY_STATUS).json({ detail });
      } else if (!res.destroyed) {
        res.destroy();
      }
      finish();
    };

    upstreamReq.on("response", (upstreamRes) => {
      const statusCode = upstreamRes.statusCode ?? BAD_GATEWAY_STATUS;
      const responseHeaders = buildForwardResponseHeaders(upstreamRes.headers);
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(statusCode, responseHeaders);
      }
      upstreamRes.on("error", () => {
        if (!res.destroyed) {
          res.destroy();
        }
        finish();
      });
      upstreamRes.pipe(res);
    });

    upstreamReq.on("error", () => {
      handleProxyFailure("Failed to stream upload to TickLab backend.");
    });

    req.on("error", () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
      handleProxyFailure("Upload stream interrupted before completion.");
    });

    req.on("aborted", abortUpstream);
    res.on("close", () => {
      if (!res.writableFinished) {
        abortUpstream();
      }
    });
    res.on("finish", finish);

    req.pipe(upstreamReq);
  });
}
