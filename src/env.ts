// The Worker's bindings and the metadata stored beside each upload, shared by
// the API (index.ts) and the pages and bytes people open (share.ts).

import type { CounterStore } from './ledger'

type RateLimiter = {
  limit: (opts: { key: string }) => Promise<{ success: boolean }>
}

export type Bindings = {
  BUCKET: R2Bucket
  QUOTA: CounterStore
  LEDGER: DurableObjectNamespace
  GONE?: DurableObjectStorage // the ledger's own storage, set only inside it
  UPLOAD_LIMITER: RateLimiter
  DOC_LIMITER: RateLimiter
  OCR_LIMITER: RateLimiter
  GEMINI_API_KEY: string
  GEMINI_MODEL: string
  PUBLIC_ORIGIN: string
  SITE_NAME?: string
  TTL_HOURS: string
  MAX_UPLOAD_BYTES: string
  MAX_DOC_BYTES: string
  MAX_ADMIN_DOC_BYTES: string
  DOC_DAILY_COUNT: string
  DOC_DAILY_BYTES: string
  MAX_TOTAL_BYTES: string
  // R2 S3-API credentials for presigning (set as secrets)
  R2_ACCOUNT_ID: string
  R2_BUCKET_NAME: string
  R2_ACCESS_KEY_ID: string
  R2_SECRET_ACCESS_KEY: string
  // Optional shared password that lets the owner bypass the per-IP daily cap.
  // Set as a secret; unset means no bypass exists.
  ADMIN_KEY: string
}

export type DocMeta = {
  filename?: string
  contentType?: string
  size?: number
  chargedSize?: number
  uploadedAt?: number
  expiresAt?: number
  finalized?: boolean
  uploaderTag?: string
  ownerTag?: string
  dailyCharged?: boolean
  maxBytes?: number
  uploadId?: string // open multipart upload, until finalize
  parts?: number
  width?: number // picture size and length, measured by the uploader
  height?: number
  duration?: number
  poster?: boolean // poster/{id}.jpg holds a still of the video
  collection?: string[] // ids of the uploads one link gathers
}

export const COLLECTION_TYPE = 'application/vnd.docshare.collection+json'

export function docUrl(origin: string, id: string, filename: string): string {
  return `${origin}/d/${id}/${encodeURIComponent(filename)}`
}
