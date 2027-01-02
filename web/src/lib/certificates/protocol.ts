import type { Certificate, Options } from './core';

export type WorkerRequest =
  | { type: 'load'; extension: string; buffer: ArrayBuffer; text: string }
  | { type: 'inspect'; options: Options }
  | { type: 'parse'; options: Options }
  | { type: 'start' }
  | { type: 'png'; buffer: ArrayBuffer }
  | { type: 'resume' };

export type WorkerResponse =
  | { type: 'loaded'; sheets: string[] }
  | { type: 'roster'; headerRow: number; columns: string[]; nameColumn: string; rows: Certificate[]; errors: { source: number; message: string }[] }
  | { type: 'parsed'; rows: Certificate[] }
  | { type: 'render'; row: Certificate; index: number; total: number }
  | { type: 'progress'; completed: number; total: number }
  | { type: 'archive'; buffer: ArrayBuffer; part: number; count: number; completed: number; total: number }
  | { type: 'pdf'; buffer: ArrayBuffer; total: number }
  | { type: 'done'; total: number; parts: number; format: Options['format'] }
  | { type: 'error'; message: string };
