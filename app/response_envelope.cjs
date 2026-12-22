// @ts-check
'use strict';
/* Response envelope chokepoint (Phase 4b).
 *
 * The backend middleware (ts_backend/app.py, _enforce_envelope) is the
 * first net: it repairs shapes at the source. This is the second net in
 * the main process, applied to every {status, data} the renderer receives
 * (main.cjs ts:request), so a screen can never dereference a missing
 * shape, read raw response text, or mistake a malformed 2xx for success.
 *
 * Contract:
 *   - 2xx  -> data is an object with ok:true;
 *   - >=400 -> data is an object with ok:false and a plain-language
 *              error.message (existing error fields are preserved);
 *   - anything else (scalar, null, array, unparseable) -> failure
 *     envelope; on a 2xx status the status is downgraded to 500.
 *
 * Verified with `npx -p typescript@5.6.3 tsc --allowJs --checkJs --noEmit`.
 */

/**
 * Plain-language fallback for a failure that arrived without an envelope.
 * Keyed by HTTP status; deliberately free of codes, internals or jargon.
 * @type {Record<string, string>}
 */
const HTTP_MESSAGES = {
  400: 'The request could not be understood.',
  401: 'TuningSea could not verify this request. Restart the app.',
  403: 'This request was not allowed.',
  404: 'That item no longer exists.',
  409: 'That change conflicts with something else. Refresh and try again.',
  413: 'That file or request is too large.',
  415: 'That request type is not supported.',
  422: 'Some information is missing or invalid.',
  429: 'Too many requests. Wait a moment and try again.',
  500: 'Something went wrong on this computer. Try again.',
  502: 'The local service could not be reached. Try again.',
  503: 'The local service is unavailable. Try again.',
  504: 'The local service took too long to answer. Try again.',
};

/**
 * @param {number} status
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [keep] existing fields to preserve
 * @returns {{status: number, data: {ok: false, error: {code: string, message: string}}}}
 */
function failure(status, code, message, keep) {
  const error = Object.assign(
    {},
    keep && typeof keep === 'object' ? keep : {},
    { code, message },
  );
  return { status, data: { ok: false, error } };
}

/**
 * @param {number} status
 * @param {string} text raw response body
 * @returns {{status: number, data: Record<string, unknown>}}
 */
function normalizeEnvelope(status, text) {
  const raw = typeof text === 'string' ? text : '';
  const isEmpty = raw.trim() === '';
  let parsed;
  let parseFailed = false;
  if (isEmpty) {
    parsed = undefined;
  } else {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
      parseFailed = true;
    }
  }
  const fallback = HTTP_MESSAGES[String(status)] || 'The request could not be completed.';

  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (status >= 400) {
      // Only the error object survives: stray top-level fields (FastAPI's
      // `detail`, stack hints, ...) must never reach a screen. Screens read
      // exactly res.data.error.message (+ optional error.code/blockers).
      const error = parsed['error'];
      const message =
        error && typeof error === 'object' && typeof error['message'] === 'string' && error['message']
          ? error['message']
          : fallback;
      const keep = error && typeof error === 'object' ? error : undefined;
      const code =
        keep && typeof keep['code'] === 'string' && keep['code'] ? keep['code'] : 'request_failed';
      return failure(status, code, message, keep);
    }
    if (parsed['ok'] === false) {
      // A success status carrying a failure flag is a producer bug.
      return failure(500, 'bad_response', 'The local service returned an unreadable response.');
    }
    if (parsed['ok'] === true) return { status, data: parsed };
    // 2xx object missing ok: repair to ok:true (decision table).
    return { status, data: Object.assign({}, parsed, { ok: true }) };
  }

  // Empty/whitespace 2xx (incl. 204) -> {ok:true}.
  if (status >= 200 && status < 300 && isEmpty) {
    return { status, data: { ok: true } };
  }

  // Scalar, null, array, or unparseable non-empty body: never handed to a screen.
  if (status >= 400 && status < 600) {
    return failure(status, 'request_failed', fallback);
  }
  // Only truly unparseable non-empty 2xx, or parseable non-object 2xx, is a bad response.
  return failure(500, 'bad_response', 'The local service returned an unreadable response.');
}

module.exports = { normalizeEnvelope, HTTP_MESSAGES };
