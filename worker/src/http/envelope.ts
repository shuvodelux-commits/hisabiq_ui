import { generateUlid } from '../domain/ulid.ts';

export interface ErrorEnvelope {
  error: {
    code: string;
    message: string;
    details: Record<string, string>;
    traceId: string;
  };
}

export interface RpcErrorPayload {
  code: string;
  message: string;
  status: number;
  details: Record<string, string>;
}

export type RpcResult<T> =
  | { ok: true; data: T }
  | { ok: false; error: RpcErrorPayload };

export class DomainError extends Error {
  readonly code: string;
  readonly rawMessage: string;
  readonly status: number;
  readonly details: Record<string, string>;

  constructor(code: string, message: string, status = 400, details: Record<string, string> = {}) {
    super(`${code}: ${message}`);
    this.name = 'DomainError';
    this.code = code;
    this.rawMessage = message;
    this.status = status;
    this.details = details;
  }

  toRpcError(): RpcErrorPayload {
    return {
      code: this.code,
      message: this.rawMessage,
      status: this.status,
      details: this.details,
    };
  }
}

export function buildErrorEnvelope(
  code: string,
  message: string,
  details: Record<string, string> = {},
  traceId: string = generateUlid(),
): ErrorEnvelope {
  return {
    error: {
      code,
      message,
      details,
      traceId,
    },
  };
}
