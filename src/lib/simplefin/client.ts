import type { NetworkAPI, NetworkRequest, NetworkResponse } from '@wealthfolio/addon-sdk';
import { KEY_PREFIX } from '../constants';
import { parseAccountsResponse, type SfAccount, type SfBridgeError } from './parse';

/** Secret key holding base64(user:pass); resolved host-side by the network broker. */
export const AUTH_SECRET_KEY = `${KEY_PREFIX}.auth`;

const REQUEST_TIMEOUT_SECS = 20;

export interface FetchAccountsOptions {
  /** Epoch seconds. */
  startDate?: number;
  /** Epoch seconds. */
  endDate?: number;
  pending?: boolean;
  accountIds?: string[];
  balancesOnly?: boolean;
}

function diagnosticCause(cause: unknown): unknown {
  if (!(cause instanceof Error)) return cause;

  const details: Record<string, unknown> = {
    name: cause.name,
    message: cause.message,
    stack: cause.stack,
  };
  if ('code' in cause) details.code = cause.code;
  if ('errno' in cause) details.errno = cause.errno;
  if ('syscall' in cause) details.syscall = cause.syscall;
  if ('status' in cause) details.status = cause.status;
  if ('statusCode' in cause) details.statusCode = cause.statusCode;
  if ('type' in cause) details.type = cause.type;
  return details;
}

function requestFailure(
  message: string,
  request: Record<string, unknown>,
  response: { status: number; headers: Record<string, string>; body: string } | null,
  cause?: unknown,
): Error {
  const error = new Error(message);
  if (cause !== undefined) Object.assign(error, { cause });
  const diagnosticDetails: Record<string, unknown> = { request, response };
  if (cause !== undefined) diagnosticDetails.cause = diagnosticCause(cause);
  Object.assign(error, { diagnosticDetails });
  return error;
}

export async function fetchAccounts(
  net: NetworkAPI,
  baseUrl: string,
  options: FetchAccountsOptions,
): Promise<{ accounts: SfAccount[]; errors: SfBridgeError[] }> {
  const url = new URL(`${baseUrl}/accounts`);

  if (options.startDate !== undefined) {
    url.searchParams.set('start-date', String(options.startDate));
  }
  if (options.endDate !== undefined) {
    url.searchParams.set('end-date', String(options.endDate));
  }
  if (options.pending) {
    url.searchParams.set('pending', '1');
  }
  if (options.balancesOnly) {
    url.searchParams.set('balances-only', '1');
  }
  for (const id of options.accountIds ?? []) {
    url.searchParams.append('account', id);
  }

  const request: NetworkRequest & { timeoutSecs: number } = {
    url: url.toString(),
    method: 'GET',
    auth: { type: 'basic', secretKey: AUTH_SECRET_KEY },
    timeoutSecs: REQUEST_TIMEOUT_SECS,
  };
  const requestDetails = {
    method: request.method,
    url: `${url.origin}${url.pathname}`,
    query: Object.fromEntries(url.searchParams.entries()),
    auth: request.auth,
    timeoutSecs: request.timeoutSecs,
  };

  let response: NetworkResponse;
  const requestStartedAt = performance.now();
  try {
    response = await net.request(request);
  } catch (error) {
    const elapsedMs = Math.round(performance.now() - requestStartedAt);
    throw requestFailure(
      `SimpleFIN network.request(GET /accounts) rejected after ${elapsedMs} ms ` +
        `(configured timeout: ${REQUEST_TIMEOUT_SECS} seconds)`,
      { ...requestDetails, elapsedMs },
      null,
      error,
    );
  }

  if (response.status !== 200) {
    throw requestFailure(
      `SimpleFIN Bridge returned HTTP ${response.status}`,
      requestDetails,
      response,
    );
  }

  let payload: unknown;
  try {
    payload = JSON.parse(response.body);
  } catch (error) {
    throw requestFailure(
      'SimpleFIN Bridge returned a body that is not valid JSON',
      requestDetails,
      response,
      error,
    );
  }

  try {
    // Bridge errors are returned, not thrown: a failing institution must not
    // prevent the healthy accounts in the same response from syncing.
    return parseAccountsResponse(payload);
  } catch (error) {
    throw requestFailure(
      'SimpleFIN accounts response could not be parsed',
      requestDetails,
      response,
      error,
    );
  }
}
