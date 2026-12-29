export interface DemoAttachment {
  id: string;
  filename: string;
  mime_type: string;
  size: number;
  bytes: Uint8Array;
  inline: boolean;
}

export interface DemoMessage {
  id: string;
  thread_id: string;
  outgoing: boolean;
  from: { name: string; email: string };
  to: { name: string; email: string }[];
  cc: { name: string; email: string }[];
  reply_to: { name: string; email: string }[];
  subject: string;
  date: number;
  text: string;
  html: string | null;
  message_id: string;
  auth: Record<string, unknown> | null;
  attachments: { id: string; filename: string; mime_type: string; size: number; inline: boolean }[];
  local?: boolean;
}

export interface DemoResult {
  status: number;
  data?: unknown;
  error?: string;
}

export interface DemoEngine {
  handle(method: string, pathWithQuery: string, body?: unknown): DemoResult;
  reset(): void;
  flushDueSends(): void;
  commitDraftSend(draftId: string): boolean;
  getMessage(id: string): DemoMessage | null;
  getAttachment(id: string): DemoAttachment | null;
  getCoverPng(): Uint8Array;
  textToHtml(text: string): string;
}

export function createDemoEngine(now?: number, origin?: string): DemoEngine;
