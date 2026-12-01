/**
 * Copyright (c) 2018, 1Kosmos Inc. All rights reserved.
 * Licensed under 1Kosmos Open Source Public License version 1.0 (the 'License');
 * You may not use this file except in compliance with the License. 
 * You may obtain a copy of this license at 
 *    https://github.com/1Kosmos/1Kosmos_License/blob/main/LICENSE.txt
 */
'use strict';
const fetch = require('node-fetch');
const NodeCache = require('node-cache');
const httpStatus = require('http-status');
const http = require('http');
const https = require('https');
const keepAliveAgent = require('./KeepAliveAgent');
const { randomUUID: uuidv4 } = require('crypto');
const cache = new NodeCache();

// Used only for the single retry after a connection reset, so it can never pick a stale pooled socket.
const freshHttpAgent = new http.Agent({ keepAlive: false });
const freshHttpsAgent = new https.Agent({ keepAlive: false });
const freshAgent = (_parsedURL) => _parsedURL.protocol == 'http:' ? freshHttpAgent : freshHttpsAgent;

const RESET_RETRY_METHODS = ['get', 'head'];

const isConnectionReset = (error) => {
    if (!error) {
        return false;
    }
    if (error.code === 'ECONNRESET') {
        return true;
    }
    return typeof error.message === 'string' && error.message.includes('socket hang up');
};

const hostMappingString = Buffer.from(process.env.HOST_MAPPING || '', 'base64').toString('utf-8');
const hostMap = hostMappingString ? JSON.parse(hostMappingString) : null;


const createRequestID = (requestId = {}) => {
    const ts = Math.round(new Date().getTime() / 1000);
    const uuid = requestId.uuid || uuidv4();
    const appid = 'com.1kosmos.nodejs-helper.request';

    return { ...requestId, ts, uuid, appid };
};
/*
request object 
{
    method: get/put/post/delete/patch
    url
    headers: {k:v}
    body: json
    rawBody: optional — a pre-built request body sent VERBATIM (no JSON.stringify), e.g. a form-data
             stream, Buffer, or string. Takes precedence over body/urlSearchParams when present. If it
             exposes getHeaders() (form-data), those headers are merged in without overriding caller headers.
    responseType: optional — 'buffer' to return the raw response body as a Buffer on ret.buffer (binary
             downloads); omit for the default ret.text + best-effort ret.json.
    cacheKey: string / optional
    ttl: seconds
    keepAlive: boolean / optional
    retryOnReset: boolean / optional — GET/HEAD are retried once on a fresh connection after a connection
             reset (ECONNRESET / socket hang up). Set true to allow the same for a read-only call made with
             another method. Never set it for calls that write.
    preCacheCallback: function(object) return for what to cache OR null to skip cache.
}
*/
const executeRequest = async (object) => {
    let logger = object.logger ? object.logger : object.Logger

    if (object.deleteCacheKey) {
        const countDeleted = cache.del(object.deleteCacheKey);
        logger.info(`WTM ${object.method} called to URL:${object.url} with requestId: ${object.requestID ? JSON.stringify(object.requestID) : 'n/a'}  removed cache: ${countDeleted}}`);
    }

    let readFresh = object.read_fresh ? object.read_fresh : false;

    let cachedData = object.cacheKey && !readFresh ? await cache.get(object.cacheKey) : null;

    if (logger) {
        logger.info(`WTM ${object.method} call to URL: ${object.url} with requestId: ${object.requestID ? JSON.stringify(object.requestID) : 'n/a'} w/ keepAlive: ${ object.keepAlive ? 'enabled' : 'disabled'} will use cache: ${cachedData ? "yes" : "no"}`);
    }


    if (cachedData) {
        return cachedData;
    }

    let t0 = Date.now();

    let request = {
        method: object.method
    };

    if (object.headers) {
        request.headers = object.headers;
    }
    // Body selection (first match wins):
    //  - rawBody: send a pre-built body VERBATIM (no JSON.stringify) — e.g. a form-data stream, Buffer,
    //    or string. Opt-in only; when absent the existing body/urlSearchParams behavior is unchanged.
    //    If rawBody exposes getHeaders() (form-data), its part headers (multipart Content-Type with the
    //    generated boundary) are merged in WITHOUT overriding any header the caller set explicitly.
    //  - body: legacy JSON path — JSON.stringify as before.
    //  - urlSearchParams: legacy form-urlencoded path.
    if (object.rawBody !== undefined && object.rawBody !== null) {
        request.body = object.rawBody;
        if (typeof object.rawBody.getHeaders === 'function') {
            request.headers = { ...object.rawBody.getHeaders(), ...(request.headers || {}) };
        }
    } else if (object.body) {
        request.body = JSON.stringify(object.body);
    } else if (object.urlSearchParams) {
        request.body = object.urlSearchParams
    }

    if (object.keepAlive) {
        request.agent = keepAliveAgent
    }

    if (object.agent) {
        request.agent = object.agent
    }

    if (object.timeout !== undefined) {
        request.timeout = object.timeout;
    }

    // Support AbortController signal for request cancellation.
    // Caller passes { signal: abortController.signal } to allow aborting the request externally.
    if (object.signal) {
        request.signal = object.signal;
    }

    /**
     * Added host mapping support for multi-site hosting
     */
    if (hostMap) {
      try {
        const host = new URL(object.url).hostname;

        // Verify that the requested Host is configured in HOST_MAPPING
        if (hostMap?.[host]) {
          object.url = object.url.replace(host, hostMap[host]);
          if (logger) {
            logger.info(
              `WTM URL updated using host map. Original host: ${host}, Mapped as: ${
                hostMap[host]
              }, Updated URL: ${object.url}, requestId: ${
                object.requestID ? JSON.stringify(object.requestID) : 'n/a'
              }`
            );
          }
        }
      } catch (error) {
        if (logger) {
          logger.info(
            `WTM Failed to apply host map. Error: ${
              error.message
            }, requestId: ${
              object.requestID ? JSON.stringify(object.requestID) : 'n/a'
            }`
          );
        }
      }
    }

    let ret = {};
    let api_response;
    try {
        api_response = await fetch(object.url, request);
    } catch (error) {
        if (!isConnectionReset(error)) {
            throw error;
        }

        const method = (object.method || 'get').toLowerCase();
        const replayableBody = object.rawBody === undefined || object.rawBody === null
            || typeof object.rawBody === 'string' || Buffer.isBuffer(object.rawBody);
        const canRetry = !object.agent && replayableBody
            && (RESET_RETRY_METHODS.includes(method) || object.retryOnReset === true);

        let host = 'n/a';
        try {
            host = new URL(object.url).host;
        } catch (urlError) {
            // keep 'n/a'
        }
        const resetLog = `WTM reset method=${method} host=${host} code=${error.code || 'n/a'} requestId: ${object.requestID ? JSON.stringify(object.requestID) : 'n/a'}`;

        if (!canRetry) {
            if (logger) {
                logger.info(`${resetLog} attempt=1 outcome=not_retried`);
            }
            throw error;
        }

        try {
            api_response = await fetch(object.url, { ...request, agent: freshAgent });
        } catch (retryError) {
            if (logger) {
                logger.info(`${resetLog} attempt=2 outcome=retry_failed retryCode=${retryError.code || 'n/a'}`);
            }
            throw retryError;
        }
        if (logger) {
            logger.info(`${resetLog} attempt=2 outcome=retry_ok`);
        }
    }
    if (api_response) {
        ret.status = api_response.status;
        // Response reading:
        //  - responseType === 'buffer': return the raw body as a Buffer on ret.buffer (e.g. image/binary
        //    downloads). Opt-in only; text/json are NOT read in this mode. When absent, the existing
        //    text + best-effort JSON parse behavior is byte-for-byte unchanged.
        //  - default: ret.text (always) + ret.json (best-effort parse, unchanged).
        if (object.responseType === 'buffer') {
            ret.buffer = Buffer.from(await api_response.arrayBuffer());
        } else {
            ret.text = await api_response.text();
            try {
                ret.json = JSON.parse(ret.text);
            } catch (error) {
                //ret.error = error; //MK: SEP/2 this is not supposed to be an error
                if (logger) {
                    logger.info(`WTM ${object.method} called to URL:${object.url} with requestId: ${object.requestID ? JSON.stringify(object.requestID) : 'n/a'} resulted in ${ret.status} with body: ${ret.error}`);
                }
            }
        }
    }

    const responseStatus = [
        httpStatus.UNAUTHORIZED,
        httpStatus.FORBIDDEN,
        httpStatus.INTERNAL_SERVER_ERROR
    ]
    if (responseStatus.includes(ret.status) && logger) {
        // In buffer mode there is no ret.text; log a size note instead of dumping/garbling raw bytes.
        const errBody = object.responseType === 'buffer' ? `<binary ${ret.buffer ? ret.buffer.length : 0} bytes>` : ret.text;
        logger.info(`WTM ${object.method} called to URL:${object.url} with requestId: ${object.requestID ? JSON.stringify(object.requestID) : 'n/a'} resulted in ${ret.status} with body: ${errBody}`);
    }

    if (object.cacheKey && ret.status == httpStatus.OK) {
        if (object.preCacheCallback) {
            ret = object.preCacheCallback(ret);
        }

        if (ret) {
            cache.set(object.cacheKey, ret, object.ttl);
        }
    }

    if (logger) {
        let t1 = Date.now();
        logger.info(`WTM completed for ${object.method} to URL:${object.url} with requestId: ${object.requestID ? JSON.stringify(object.requestID) : 'n/a'} in ${t1 - t0}`);
    }

    return ret;
};


module.exports = {
    executeRequest,
    createRequestID
};
