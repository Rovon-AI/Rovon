import http from "node:http";
import https from "node:https";
import type { NextApiRequest, NextApiResponse } from "next";

const DEFAULT_BACKEND_URL = "http://127.0.0.1:8000";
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

// Why Pages API route: bypasses App Router rewrite buffering so SSE events flush immediately.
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

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
): Promise<void> {
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    res.status(METHOD_NOT_ALLOWED_STATUS).json({ detail: "Method not allowed." });
    return;
  }

  const rawId = req.query.datasetId;
  const datasetId = Array.isArray(rawId) ? rawId[0] : rawId;
  if (!datasetId) {
    res.status(400).json({ detail: "Missing datasetId parameter." });
    return;
  }

  const targetUrl = new URL(
    `/api/datasets/${encodeURIComponent(datasetId)}/events`,
    BACKEND_URL,
  );
  if (req.url) {
    const queryIdx = req.url.indexOf("?");
    if (queryIdx !== -1) {
      targetUrl.search = req.url.slice(queryIdx);
    }
  }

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
      method: "GET",
      headers: forwardHeaders,
    });
    upstreamReq.setTimeout(NO_SOCKET_TIMEOUT_MS);

    const abortUpstream = () => {
      if (!upstreamReq.destroyed) {
        upstreamReq.destroy();
      }
      finish();
    };

    upstreamReq.on("response", (upstreamRes) => {
      const statusCode = upstreamRes.statusCode ?? BAD_GATEWAY_STATUS;
      const responseHeaders = buildForwardResponseHeaders(upstreamRes.headers);
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(statusCode, responseHeaders);
        res.flushHeaders();
      }
      upstreamRes.on("error", () => {
        if (!res.destroyed) {
          res.destroy();
        }
        finish();
      });
      upstreamRes.on("end", finish);
      upstreamRes.pipe(res);
    });

    upstreamReq.on("error", () => {
      if (!res.headersSent && !res.destroyed) {
        res.status(BAD_GATEWAY_STATUS).json({ detail: "Failed to connect to TickLab SSE stream." });
      } else if (!res.destroyed) {
        res.destroy();
      }
      finish();
    });

    req.on("aborted", abortUpstream);
    res.on("close", () => {
      if (!res.writableFinished) {
        abortUpstream();
      }
    });
    res.on("finish", finish);
    upstreamReq.end();
  });
}
