export const PROTOCOL_VERSION = 1 as const;

export const JSON_RPC_VERSION = "2.0" as const;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  SERVER_NOT_INITIALIZED: -32002,
} as const;

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export type JsonRpcResponse =
  | {
      jsonrpc: "2.0";
      id: JsonRpcId;
      result: unknown;
    }
  | {
      jsonrpc: "2.0";
      id: JsonRpcId;
      error: JsonRpcErrorObject;
    };

export interface InitializeResult {
  protocolVersion: typeof PROTOCOL_VERSION;
  agavVersion: string;
  platform: NodeJS.Platform;
  capabilities: Record<string, never>;
}

export interface AppServerInfo {
  agavVersion: string;
  platform: NodeJS.Platform;
}

export interface DispatchResult {
  response?: JsonRpcResponse;
  shouldExit?: boolean;
}

export function createSuccessResponse(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return {
    jsonrpc: JSON_RPC_VERSION,
    id,
    result,
  };
}

export function createErrorResponse(
  id: JsonRpcId,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  const error: JsonRpcErrorObject = data === undefined ? { code, message } : { code, message, data };
  return {
    jsonrpc: JSON_RPC_VERSION,
    id,
    error,
  };
}
