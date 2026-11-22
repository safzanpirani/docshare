import { AwsClient } from 'aws4fetch'

type PresignEnv = {
  R2_ACCOUNT_ID: string
  R2_BUCKET_NAME: string
  R2_ACCESS_KEY_ID: string
  R2_SECRET_ACCESS_KEY: string
}

// Mint a short-lived presigned PUT URL so the browser can upload the file
// bytes straight to R2 — bypassing the Worker request-body limit (~100 MB on
// Free/Pro) and the Worker CPU/duration cost of streaming a large file.
//
// Requires an R2 S3-API token (Access Key ID + Secret) set as Worker secrets.
// Create one at: Cloudflare dashboard → R2 → Manage R2 API Tokens.
export async function presignPutUrl(
  env: PresignEnv,
  key: string,
  size: number,
  expiresSeconds = 1800,
): Promise<string> {
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  })

  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${key}`
  const url = new URL(endpoint)
  url.searchParams.set('X-Amz-Expires', String(expiresSeconds))

  const signed = await client.sign(url.toString(), {
    method: 'PUT',
    headers: { 'content-length': String(size) },
    aws: { signQuery: true, allHeaders: true },
  })
  return signed.url
}

// Server-side S3 CopyObject within the same R2 bucket. Avoids streaming
// multi-gigabyte bodies through the Worker isolate (which risks CPU/wall-time
// limits) during /api/doc/finalize.
export async function copyR2Object(
  env: PresignEnv,
  sourceKey: string,
  destKey: string,
  contentType: string,
  ifMatch?: string,
): Promise<void> {
  const client = new AwsClient({
    accessKeyId: env.R2_ACCESS_KEY_ID,
    secretAccessKey: env.R2_SECRET_ACCESS_KEY,
    service: 's3',
    region: 'auto',
  })

  const endpoint = `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com/${env.R2_BUCKET_NAME}/${destKey}`
  const headers: Record<string, string> = {
    'x-amz-copy-source': `/${env.R2_BUCKET_NAME}/${sourceKey}`,
    'x-amz-metadata-directive': 'REPLACE',
    'content-type': contentType,
  }
  if (ifMatch) headers['x-amz-copy-source-if-match'] = ifMatch
  const res = await client.fetch(endpoint, { method: 'PUT', headers })
  const text = await res.text().catch(() => '')
  if (!res.ok || !text.includes('<CopyObjectResult')) {
    throw new Error(`R2 CopyObject failed (${res.status}): ${text.slice(0, 200)}`)
  }
}
