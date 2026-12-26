const OCR_PROMPT =
  'Extract all text visible in this image. Output only the extracted text — no preamble, no commentary, no markdown. Preserve line breaks where they are meaningful.'

const GEMINI_HOST = 'generativelanguage.googleapis.com'

export async function runOcr(
  imageBytes: ArrayBuffer,
  mimeType: string,
  apiKey: string,
  model: string,
): Promise<string> {
  const url = new URL(
    `https://${GEMINI_HOST}/v1beta/models/${encodeURIComponent(model)}:generateContent`,
  )
  // Google's service takes the key in x-goog-api-key; keeping it out of the URL
  // stops it landing in request logs and proxy traces.
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (url.hostname === GEMINI_HOST) headers['x-goog-api-key'] = apiKey
  else url.searchParams.set('key', apiKey)

  const body = {
    contents: [
      {
        parts: [
          {
            inline_data: {
              // Must match the bytes actually sent. Hardcoding image/webp here
              // meant PNG uploads were handed to Gemini mislabelled.
              mime_type: mimeType,
              data: arrayBufferToBase64(imageBytes),
            },
          },
          { text: OCR_PROMPT },
        ],
      },
    ],
    generationConfig: { temperature: 0 },
  }

  const res = await fetch(url.toString(), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  })

  if (!res.ok) {
    throw new Error(`gemini ${res.status}: ${(await res.text()).slice(0, 500)}`)
  }

  const json = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[]
  }
  const text = json.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? '')
    .join('')
  if (typeof text !== 'string') {
    throw new Error('gemini returned no text')
  }
  return text.trim()
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary)
}
