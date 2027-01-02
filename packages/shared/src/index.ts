import { z } from 'zod';

const identifierSchema = z.string().trim().min(1).max(256);
const datasetIdSchema = z.string().regex(/^ds_[a-zA-Z0-9_-]{1,80}$/);
const jobIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const scalarSchema = z.union([z.string().max(16_384), z.number().finite(), z.boolean(), z.null()]);

export const datasetIdParamSchema = z.object({ id: datasetIdSchema });
export const jobIdParamSchema = z.object({ id: jobIdSchema });

const queryFilterSchema = z.discriminatedUnion('op', [
  z.object({ col: identifierSchema, op: z.enum(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'contains']), value: scalarSchema }),
  z.object({ col: identifierSchema, op: z.enum(['in', 'notIn']), vals: z.array(scalarSchema).min(1).max(1_000) }),
  z.object({ col: identifierSchema, op: z.literal('between'), values: z.tuple([scalarSchema, scalarSchema]) }),
  z.object({ col: identifierSchema, op: z.enum(['isNull', 'isNotNull']) }),
]);

const queryRangeSchema = z.object({ from: z.iso.date(), to: z.iso.date() }).refine(({ from, to }) => from <= to, 'Tanggal awal harus sebelum atau sama dengan tanggal akhir');

export const querySpecSchema = z.object({
  dataset: datasetIdSchema,
  grain: z.enum(['day', 'month']),
  range: queryRangeSchema,
  measures: z.array(z.object({
    fn: z.enum(['sum', 'count', 'avg', 'min', 'max']),
    col: identifierSchema.optional(),
    as: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,62}$/),
  }).superRefine((measure, ctx) => {
    if (measure.fn !== 'count' && !measure.col) ctx.addIssue({ code: 'custom', path: ['col'], message: 'Kolom wajib untuk agregasi ini' });
  })).min(1).max(20),
  groupBy: z.array(identifierSchema).max(20).default([]),
  filters: z.array(queryFilterSchema).max(100).default([]),
  limit: z.number().int().min(1).max(5_000).default(1_000),
});
export type QuerySpec = z.infer<typeof querySpecSchema>;
export type QueryFilter = z.infer<typeof queryFilterSchema>;

export const rowsRequestSchema = z.object({
  cursor: z.object({ value: scalarSchema, rid: z.number().int().positive() }).optional(),
  limit: z.number().int().min(1).max(200).default(100),
  sort: z.object({ col: identifierSchema, direction: z.enum(['asc', 'desc']).default('asc') }).optional(),
  filters: z.array(queryFilterSchema).max(100).default([]),
});
export type RowsRequest = z.infer<typeof rowsRequestSchema>;

export const columnDefinitionSchema = z.object({
  name: identifierSchema,
  type: z.enum(['DATE', 'TIMESTAMP', 'DOUBLE', 'BIGINT', 'VARCHAR', 'BOOLEAN']),
  role: z.enum(['date', 'measure', 'dimension', 'id', 'ignore']).default('dimension'),
  required: z.boolean().default(false),
});
export type ColumnDefinition = z.infer<typeof columnDefinitionSchema>;

export const importModeSchema = z.enum(['replace', 'append', 'upsert']);
export const importPreviewOptionsSchema = z.object({
  encoding: z.enum(['utf-8', 'utf-16le', 'latin1']).default('utf-8'),
  delimiter: z.enum([',', ';', '\t', '|']).default(','),
  hasHeader: z.boolean().default(true),
  headerRow: z.number().int().min(1).max(10_000).default(1),
  dateFormat: z.enum(['auto', 'DD-MM-YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD']).default('auto'),
  decimalSeparator: z.enum(['.', ',']).default('.'),
  sheet: z.string().min(1).max(255).optional(),
});
export type ImportPreviewOptions = z.infer<typeof importPreviewOptionsSchema>;

export const uploadMetadataSchema = z.object({
  filename: z.string().trim().min(1).max(255).refine((value) => !/[\\/\u0000-\u001f]/.test(value), 'Nama file tidak valid'),
  size: z.number().int().positive().max(10 * 1024 * 1024 * 1024),
  contentType: z.string().max(255).optional(),
});
export type UploadMetadata = z.infer<typeof uploadMetadataSchema>;

export const importConfirmSchema = z.object({
  uploadId: z.string().regex(/^[a-f0-9-]{16,80}$/i),
  dataset: datasetIdSchema.optional(),
  datasetName: z.string().trim().min(1).max(200).optional(),
  mode: importModeSchema,
  options: importPreviewOptionsSchema,
  columns: z.array(columnDefinitionSchema).min(1).max(500),
  dateColumn: identifierSchema.nullable().optional(),
  keys: z.array(identifierSchema).max(20).default([]),
}).superRefine((value, ctx) => {
  if (!value.dataset && !value.datasetName) ctx.addIssue({ code: 'custom', path: ['datasetName'], message: 'Nama dataset wajib untuk dataset baru' });
  if (value.mode === 'upsert' && value.keys.length === 0) ctx.addIssue({ code: 'custom', path: ['keys'], message: 'Pilih minimal satu kunci untuk perbarui atau tambah' });
  const names = value.columns.map((column) => column.name);
  if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', path: ['columns'], message: 'Nama kolom harus unik' });
  for (const key of value.keys) if (!names.includes(key)) ctx.addIssue({ code: 'custom', path: ['keys'], message: `Kunci ${key} tidak ada dalam skema` });
  const activeCols = value.columns.filter(c => c.role !== 'ignore').map(c => c.name);
  for (const key of value.keys) if (!activeCols.includes(key)) ctx.addIssue({ code: 'custom', path: ['keys'], message: `Kunci ${key} tidak boleh berstatus diabaikan` });
  if (value.dateColumn && !names.includes(value.dateColumn)) ctx.addIssue({ code: 'custom', path: ['dateColumn'], message: 'Kolom tanggal tidak ada dalam skema' });
});
export type ImportConfirm = z.infer<typeof importConfirmSchema>;

export const jobKindSchema = z.enum(['import', 'export', 'compact', 'rollup']);
export const jobStatusSchema = z.object({
  id: jobIdSchema,
  dataset: datasetIdSchema.optional(),
  kind: jobKindSchema,
  status: z.enum(['queued', 'running', 'completed', 'failed', 'cancelled']),
  progress: z.number().min(0).max(1),
  message: z.string().max(2_000).optional(),
  rowsRead: z.number().int().nonnegative().optional(),
  rowsAccepted: z.number().int().nonnegative().optional(),
  rowsRejected: z.number().int().nonnegative().optional(),
  error: z.string().max(4_000).optional(),
  createdAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  result: z.record(z.string(), z.unknown()).optional(),
});
export type JobStatus = z.infer<typeof jobStatusSchema>;

export const datasetSummarySchema = z.object({
  id: datasetIdSchema,
  name: z.string().min(1).max(200),
  rowCount: z.number().int().nonnegative(),
  dateColumn: identifierSchema.nullable().optional(),
  columns: z.array(columnDefinitionSchema).default([]),
  createdAt: z.iso.datetime().optional(),
  version: z.number().int().nonnegative().default(0),
});
export type DatasetSummary = z.infer<typeof datasetSummarySchema>;
export interface AnalysisMetricConfig {
  columns: string[];
  available: string[];
}

export const rowEditSchema = z.object({
  version: z.number().int().positive(),
  changes: z.record(identifierSchema, scalarSchema).refine((changes) => Object.keys(changes).length > 0, 'Perubahan tidak boleh kosong'),
});
export const bulkEditSchema = z.object({
  filters: z.array(queryFilterSchema).max(100),
  changes: z.record(identifierSchema, scalarSchema).refine((changes) => Object.keys(changes).length > 0, 'Perubahan tidak boleh kosong'),
  expectedRows: z.number().int().nonnegative(),
});
export const bulkDeleteSchema = z.object({
  filters: z.array(queryFilterSchema).max(100),
  expectedRows: z.number().int().nonnegative(),
  permanent: z.literal(false).default(false),
});
export const restoreSchema = z.object({ changesetId: z.string().min(1).max(100) });
export const rollbackSchema = z.object({ versionId: z.string().min(1).max(100) });
export type RollbackRequest = z.infer<typeof rollbackSchema>;
export const datasetVersionSchema = z.object({
  id: z.string(),
  datasetId: z.string(),
  version: z.number().int().nonnegative(),
  rowCount: z.number().int().nonnegative(),
  description: z.string(),
  createdBy: z.string(),
  createdAt: z.string(),
  isCurrent: z.boolean().default(false),
});
export type DatasetVersion = z.infer<typeof datasetVersionSchema>;

export const exportQuerySpecSchema = querySpecSchema.extend({ range: queryRangeSchema.optional() });
export type ExportQuerySpec = z.infer<typeof exportQuerySpecSchema>;

export const exportRequestSchema = z.object({
  format: z.enum(['csv', 'xlsx']),
  scope: z.enum(['filtered', 'summary', 'pivot']).default('filtered'),
  query: exportQuerySpecSchema.optional(),
  delimiter: z.enum([',', ';']).default(';'),
  bom: z.boolean().default(true),
}).refine((value) => value.scope === 'summary' || value.query !== undefined, 'Query wajib untuk ekspor data')
  .refine((value) => value.scope === 'filtered' || value.query?.range !== undefined, 'Rentang tanggal wajib untuk ekspor ringkasan');
export type ExportRequest = z.infer<typeof exportRequestSchema>;

export const dryRunSchema = z.object({
  rowsToInsert: z.number().int().nonnegative(),
  rowsToUpdate: z.number().int().nonnegative(),
  rowsToSkip: z.number().int().nonnegative(),
  rowsToReject: z.number().int().nonnegative(),
  examples: z.array(z.record(z.string(), z.unknown())).max(20),
});
export type DryRun = z.infer<typeof dryRunSchema>;

export const apiErrorSchema = z.object({ error: z.string(), details: z.unknown().optional() });

/** Used by BFF to validate GET /api/imports/preview query params before proxying. */
export const importPreviewRequestSchema = z.object({
  uploadId: z.string().regex(/^[a-f0-9-]{16,80}$/i),
  options: importPreviewOptionsSchema.optional(),
});

/** Used by BFF routes that accept an import-job id path param. */
export const importIdParamSchema = z.object({
  id: datasetIdSchema,
  job: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
});

/** Date format tokens accepted by importPreviewOptionsSchema, exposed for UI dropdowns. */
export const dateFormatOptions = ['auto', 'DD-MM-YYYY', 'DD/MM/YYYY', 'YYYY-MM-DD'] as const;
export type DateFormatOption = typeof dateFormatOptions[number];

/** Decimal separator tokens, exposed for UI. */
export const decimalSeparatorOptions = ['.', ','] as const;
export type DecimalSeparatorOption = typeof decimalSeparatorOptions[number];

/** Pivot result row: dimension values keyed by column name, measure values keyed by pivot header. */
export interface PivotRow { [key: string]: string | number | null }

/** Top-N result item. */
export interface TopNItem { label: string; value: number }
