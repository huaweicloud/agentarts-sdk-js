import type { InvokeAgentOptions } from './runtime-client.js';

export type { RunAgentInput, AGUIEvent as AguiEvent } from '@ag-ui/core';

export type RuntimeProtocolOptions = Omit<InvokeAgentOptions, 'customPath'>;
export interface A2aOptions extends RuntimeProtocolOptions {
  /** Defaults to JSONRPC. Both bindings use the same A2A 1.0 operation names. */
  binding?: 'JSONRPC' | 'HTTP+JSON';
}

/** A2A 1.0 JSON wire models. The protobuf SDK uses different in-memory oneof objects. */
export interface A2aAgentCard {
  name: string;
  description: string;
  version: string;
  supportedInterfaces: Array<{
    url: string;
    protocolBinding: string;
    protocolVersion: string;
    tenant?: string;
  }>;
  capabilities?: { streaming?: boolean; pushNotifications?: boolean; extendedAgentCard?: boolean };
  skills?: Array<{ id: string; name: string; description: string; tags?: string[] }>;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
  [field: string]: unknown;
}

type Metadata = Record<string, unknown>;
export type A2aPart = { mediaType?: string; filename?: string; metadata?: Metadata } & (
  { text: string } | { raw: string } | { url: string } | { data: unknown }
);

export interface A2aMessage {
  messageId: string;
  role: 'ROLE_USER' | 'ROLE_AGENT';
  parts: A2aPart[];
  contextId?: string;
  taskId?: string;
  referenceTaskIds?: string[];
  metadata?: Metadata;
  extensions?: string[];
}

export interface A2aSendParams {
  message: A2aMessage;
  configuration?: {
    acceptedOutputModes?: string[];
    historyLength?: number;
    returnImmediately?: boolean;
    taskPushNotificationConfig?: Metadata;
  };
  metadata?: Metadata;
}

export interface A2aTaskStatus {
  state: string;
  message?: A2aMessage;
  timestamp?: string;
}

export interface A2aArtifact {
  artifactId: string;
  parts: A2aPart[];
  name?: string;
  description?: string;
  metadata?: Metadata;
  extensions?: string[];
}

export interface A2aTask {
  id: string;
  contextId: string;
  status: A2aTaskStatus;
  artifacts?: A2aArtifact[];
  history?: A2aMessage[];
  metadata?: Metadata;
}

export type A2aSendResult =
  { task: A2aTask; message?: never } | { message: A2aMessage; task?: never };
type Update = { taskId: string; contextId: string; metadata?: Metadata };
export type A2aStreamEvent =
  | A2aSendResult
  | { statusUpdate: Update & { status: A2aTaskStatus } }
  | { artifactUpdate: Update & { artifact: A2aArtifact; append?: boolean; lastChunk?: boolean } };

export interface A2aTaskList {
  tasks?: A2aTask[];
  pageSize?: number;
  totalSize?: number;
  nextPageToken?: string;
}

interface Operations {
  SendMessage: A2aSendParams;
  SendStreamingMessage: A2aSendParams;
  GetTask: { id: string; historyLength?: number };
  CancelTask: { id: string; metadata?: Metadata };
  SubscribeToTask: { id: string };
  ListTasks: {
    contextId?: string;
    status?: string;
    pageSize?: number;
    pageToken?: string;
    historyLength?: number;
    includeArtifacts?: boolean;
    statusTimestampAfter?: string;
  };
}

export type A2aRequest = {
  [M in keyof Operations]: {
    method: M;
    params: Operations[M] & { tenant?: string };
    /** Optional JSON-RPC envelope fields. The client generates a request ID when omitted. */
    jsonrpc?: '2.0';
    id?: string | number | null;
  };
}[keyof Operations];

export interface A2aResults {
  SendMessage: A2aSendResult;
  SendStreamingMessage: AsyncGenerator<A2aStreamEvent>;
  GetTask: A2aTask;
  CancelTask: A2aTask;
  SubscribeToTask: AsyncGenerator<A2aStreamEvent>;
  ListTasks: A2aTaskList;
}
