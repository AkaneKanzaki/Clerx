import type { Certificate, Options } from './core';

export type WorkerRequest =
  | { type: 'load'; extension: string; buffer: ArrayBuffer; text: string }
  | { type: 'parse'; options: Options }
  | { type: 'start' }
  | { type: 'png'; buffer: ArrayBuffer }
  | { type: 'resume' };

export type WorkerResponse =
  | { type: 'loaded'; sheets: string[] }
  | { type: 'parsed'; rows: Certificate[] }
  | { type: 'render'; row: Certificate; index: number; total: number }
  | { type: 'progress'; completed: number; total: number }
  | { type: 'archive'; buffer: ArrayBuffer; part: number; count: number; completed: number; total: number }
  | { type: 'done'; total: number; parts: number }
  | { type: 'error'; message: string };
