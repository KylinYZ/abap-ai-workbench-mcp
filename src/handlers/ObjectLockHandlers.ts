import { McpError, ErrorCode } from "../lib/McpErrorCompat.js";
import { BaseHandler } from './BaseHandler.js';
import type { ToolDefinition } from '../types/tools.js';
import { ADTClient, session_types } from "../adt/index.js";
import { serializeJsonText } from '../lib/jsonResponse';

export class ObjectLockHandlers extends BaseHandler {
  private readonly outstandingLocks = new Set<string>();

  get hasOutstandingLocks(): boolean {
    return this.outstandingLocks.size > 0;
  }

  clearOutstandingLocks(): void {
    this.outstandingLocks.clear();
  }

  getTools(): ToolDefinition[] {
    return [{
      name: 'lock',
      description: 'Lock an object',
      inputSchema: {
        type: 'object',
        properties: {
          objectUrl: { 
            type: 'string',
            description: 'URL of the object to lock'
          },
          accessMode: { 
            type: 'string',
            description: 'Access mode for the lock',
          }
        },
        required: ['objectUrl']
      }
    }, {
      name: 'unLock',
      description: 'Unlock an object',
      inputSchema: {
        type: 'object',
        properties: {
          objectUrl: { 
            type: 'string',
            description: 'URL of the object to unlock'
          },
          lockHandle: { 
            type: 'string',
            description: 'Lock handle obtained from previous lock operation'
          }
        },
        required: ['objectUrl', 'lockHandle']
      }
    }];
  }
  async handle(toolName: string, args: any): Promise<any> {
    switch (toolName) {
      case 'lock':
        return this.handleLock(args);
      case 'unLock':
        return this.handleUnlock(args);
      default:
        throw new McpError(ErrorCode.MethodNotFound, `Unknown object lock tool: ${toolName}`);
    }
  }

  async handleLock(args: any): Promise<any> {
    const startTime = performance.now();
    try {
      // dropSession/logout reset the client to stateless; locks require a stateful session
      this.adtclient.stateful = session_types.stateful;
      const lockResult = await this.adtclient.lock(args.objectUrl, args.accessMode);
      if (lockResult.LOCK_HANDLE) this.outstandingLocks.add(lockResult.LOCK_HANDLE);
      this.trackRequest(startTime, true);
      return {
        content: [
          {
            type: 'text',
            text: serializeJsonText({
              status: 'success',
              lockHandle: lockResult.LOCK_HANDLE,
              message: 'Object locked successfully'
            })
          }
        ]
      };
    } catch (error: any) {
      this.trackRequest(startTime, false);
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to lock object: ${error.message || 'Unknown error'}`
      );
    }
  }

  async handleUnlock(args: any): Promise<any> {
    const startTime = performance.now();
    try {
      // dropSession/logout reset the client to stateless; locks require a stateful session
      this.adtclient.stateful = session_types.stateful;
      await this.adtclient.unLock(args.objectUrl, args.lockHandle);
      this.outstandingLocks.delete(args.lockHandle);
      this.trackRequest(startTime, true);
      return {
        content: [
          {
            type: 'text',
            text: serializeJsonText({
              status: 'success',
              message: 'Object unlocked successfully'
            })
          }
        ]
      };
    } catch (error: any) {
      this.trackRequest(startTime, false);
      throw new McpError(
        ErrorCode.InternalError,
        `Failed to unlock object: ${error.message || 'Unknown error'}`
      );
    }
  }
}
