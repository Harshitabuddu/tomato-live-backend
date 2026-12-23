export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function formatError(err, requestId) {
  if (err instanceof AppError) {
    const payload = {
      error: {
        code: err.code,
        message: err.message,
        request_id: requestId
      }
    };
    if (err.details !== undefined) {
      payload.error.details = err.details;
    }
    return { status: err.status, body: payload };
  }

  return {
    status: 500,
    body: {
      error: {
        code: 'INTERNAL_SERVER_ERROR',
        message: 'An unexpected error occurred',
        request_id: requestId
      }
    }
  };
}

export function sendJson(res, status, data, extraHeaders = {}) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(payload);
}

export function sendError(res, err, requestId, extraHeaders = {}) {
  const { status, body } = formatError(err, requestId);
  sendJson(res, status, body, extraHeaders);
}
