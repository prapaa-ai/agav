import {
  JSON_RPC_ERROR_CODES,
  JSON_RPC_VERSION,
  PROTOCOL_VERSION,
  createErrorResponse,
  createSuccessResponse,
  type AppServerInfo,
  type DispatchResult,
  type InitializeResult,
  type JsonRpcId,
} from "./protocol.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return value === null || typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

function extractResponseId(raw: Record<string, unknown>): JsonRpcId {
  return Object.prototype.hasOwnProperty.call(raw, "id") && isValidId(raw.id) ? raw.id : null;
}

function hasInvalidParams(raw: Record<string, unknown>): boolean {
  if (!Object.prototype.hasOwnProperty.call(raw, "params") || raw.params === undefined) {
    return false;
  }
  return !isPlainObject(raw.params);
}

export interface AppServerDispatcher {
  isInitialized(): boolean;
  handleLine(line: string): DispatchResult;
}

export function createAppServerDispatcher(info: AppServerInfo): AppServerDispatcher {
  let initialized = false;

  const handleRequest = (id: JsonRpcId, method: string, raw: Record<string, unknown>): DispatchResult => {
    if (!initialized) {
      if (method !== "initialize") {
        return {
          response: createErrorResponse(
            id,
            JSON_RPC_ERROR_CODES.SERVER_NOT_INITIALIZED,
            "Server not initialized",
          ),
        };
      }
      if (hasInvalidParams(raw)) {
        return {
          response: createErrorResponse(
            id,
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            "Invalid params: expected an object",
          ),
        };
      }
      initialized = true;
      const result: InitializeResult = {
        protocolVersion: PROTOCOL_VERSION,
        agavVersion: info.agavVersion,
        platform: info.platform,
        capabilities: {},
      };
      return { response: createSuccessResponse(id, result) };
    }

    if (method === "initialize") {
      return {
        response: createErrorResponse(
          id,
          JSON_RPC_ERROR_CODES.INVALID_REQUEST,
          "Server already initialized",
        ),
      };
    }

    if (method === "shutdown") {
      if (hasInvalidParams(raw)) {
        return {
          response: createErrorResponse(
            id,
            JSON_RPC_ERROR_CODES.INVALID_PARAMS,
            "Invalid params: expected an object",
          ),
        };
      }
      return {
        response: createSuccessResponse(id, null),
        shouldExit: true,
      };
    }

    return {
      response: createErrorResponse(
        id,
        JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND,
        `Method not found: ${method}`,
      ),
    };
  };

  return {
    isInitialized() {
      return initialized;
    },

    handleLine(line: string): DispatchResult {
      if (!line.trim()) {
        return {};
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return {
          response: createErrorResponse(null, JSON_RPC_ERROR_CODES.PARSE_ERROR, "Parse error"),
        };
      }

      if (!isPlainObject(parsed)) {
        return {
          response: createErrorResponse(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, "Invalid Request"),
        };
      }

      const hasId = Object.prototype.hasOwnProperty.call(parsed, "id");
      const responseId = extractResponseId(parsed);

      if (
        parsed.jsonrpc !== JSON_RPC_VERSION ||
        typeof parsed.method !== "string" ||
        parsed.method.length === 0
      ) {
        return {
          response: createErrorResponse(
            responseId,
            JSON_RPC_ERROR_CODES.INVALID_REQUEST,
            "Invalid Request",
          ),
        };
      }

      if (hasId && !isValidId(parsed.id)) {
        return {
          response: createErrorResponse(null, JSON_RPC_ERROR_CODES.INVALID_REQUEST, "Invalid Request"),
        };
      }

      // JSON-RPC notifications omit "id" and must never receive a response.
      if (!hasId) {
        return {};
      }

      return handleRequest(responseId, parsed.method, parsed);
    },
  };
}
