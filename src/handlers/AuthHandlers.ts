import { STATUS_CODES } from 'node:http';
import { McpError, ErrorCode } from "../lib/McpErrorCompat.js";
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import { sourceCache } from '../lib/sourceCache.js';
import { serializeJsonText } from '../lib/jsonResponse';
import { adtHttpStatus, fromException } from '../adt/index.js';

export class LogoutError extends McpError {
  constructor(error: unknown) {
    const status = adtHttpStatus(fromException(error));
    const httpStatus = status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599
      ? status : undefined;
    const detail = httpStatus === undefined ? 'No HTTP status available' : STATUS_CODES[httpStatus] ?? 'Unknown HTTP status';
    const reason = httpStatus === undefined ? detail : `HTTP ${httpStatus} ${detail}`;
    super(ErrorCode.InternalError, `Logout failed: local logout completed. Remote SAP ICF logoff failed (${reason}).`, {
      localLoggedOut: true,
      remoteLogoff: { status: 'failed', httpStatus, detail }
    });
  }
}

export class AuthHandlers extends BaseHandler {
  getTools(): ToolDefinition[] {
    return [
      {
        name: 'login',
        description: 'Authenticate with ABAP system',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      },
      {
        name: 'logout',
        description: 'Terminate ABAP session',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      },
      {
        name: 'dropSession',
        description: 'Clear local session cache',
        inputSchema: {
          type: 'object',
          properties: {}
        }
      }
    ];
  }

  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'login':
        return this.handleLogin(args);
      case 'logout':
        return this.handleLogout(args);
      case 'dropSession':
        return this.handleDropSession(args);
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown auth tool: ${toolName}`);
    }
  }

  private async handleLogin(args: any) {
    const startTime = performance.now();
    try {
      await this.adtclient.login();
      this.trackRequest(startTime, true);
      return {
        content: [
          {
            type: 'text',
            // ADTClient.login() intentionally returns no payload; keep MCP content valid.
            text: serializeJsonText({ status: 'Logged in successfully' })
          }
        ]
      };
    } catch (error: any) {
      this.trackRequest(startTime, false);
      throw new McpError(
        ErrorCode.InternalError,
        `Login failed: ${error.message || 'Unknown error'}`
      );
    }
  }

  private async handleLogout(args: any) {
    const startTime = performance.now();
    try {
      await this.adtclient.logout();
      sourceCache.clear();
      this.trackRequest(startTime, true);
      return {
        content: [
          {
            type: 'text',
            text: serializeJsonText({
              status: 'Logged out successfully',
              localLoggedOut: true,
              remoteLogoff: { status: 'ok' }
            })
          }
        ]
      };
    } catch (error) {
      this.trackRequest(startTime, false);
      throw new LogoutError(error);
    }
  }

  private async handleDropSession(args: any) {
    const startTime = performance.now();
    try {
      await this.adtclient.dropSession();
      sourceCache.clear();
      this.trackRequest(startTime, true);
      return {
        content: [
          {
            type: 'text', 
            text: serializeJsonText({ status: 'Session cleared' })
          }
        ]
      };
    } catch (error: any) {
      this.trackRequest(startTime, false);
      throw new McpError(
        ErrorCode.InternalError,
        `Drop session failed: ${error.message || 'Unknown error'}`
      );
    }
  }
}
